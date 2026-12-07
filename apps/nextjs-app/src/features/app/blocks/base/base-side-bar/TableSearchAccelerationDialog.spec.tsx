import { HttpError, Role } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import { SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED } from '@teable/openapi';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, userEvent, waitFor } from '@/test-utils';
import { TableSearchAccelerationDialog } from './TableSearchAccelerationDialog';

const api = vi.hoisted(() => ({
  getTableSearchAccelerationStatus: vi.fn(),
  getTablePermission: vi.fn(),
  getTableSearchAccelerationQuotaPreview: vi.fn(),
  setTableSearchAcceleration: vi.fn(),
  getSpaceById: vi.fn(),
}));
vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  ...api,
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const largeTableMessage = 'Confirmation is required for tables with 50000 or more records';
const status = (
  intentState: OpenApi.ITableSearchAccelerationStatusVo['intentState'],
  serving = false
) => ({
  data: { tableId: 'tbl1', intentState, serving },
});
const open = (
  props?: Partial<
    Pick<
      ComponentProps<typeof TableSearchAccelerationDialog>,
      'searchRequired' | 'allowEnable' | 'onReady' | 'onOpenChange'
    >
  >
) =>
  render(
    <TableSearchAccelerationDialog
      baseId="bse1"
      tableId="tbl1"
      tableName="Orders"
      spaceId="spc1"
      onOpenChange={vi.fn()}
      {...props}
    />
  );

async function clickAction(action: string) {
  const button = await screen.findByRole('button', { name: `table:searchAcceleration.${action}` });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}

beforeEach(() => {
  vi.resetAllMocks();
  api.getSpaceById.mockResolvedValue({ data: { role: Role.Creator } });
  api.getTablePermission.mockResolvedValue({ data: { table: { 'table|update': true } } });
  api.getTableSearchAccelerationStatus.mockResolvedValue(status('disabled'));
  api.getTableSearchAccelerationQuotaPreview.mockResolvedValue({ data: { quota: null } });
});

describe('table search acceleration settings', () => {
  it.each([
    ['disabled', true, 'notServing', 'enable'],
    ['preparing', true, 'preparingDetail', null],
    ['enabled', true, 'serving', 'disable'],
    ['enabled', false, 'enabledNotReady', 'disable'],
    ['disabling', true, 'disablingDetail', null],
    ['failed', true, 'failedDetail', 'resetOff'],
  ] as const)(
    'renders %s (serving %s) with its precise action',
    async (state, serving, detail, action) => {
      api.getTableSearchAccelerationStatus.mockResolvedValue(status(state, serving));
      open();
      expect(await screen.findByText(`table:searchAcceleration.state.${state}`)).toBeVisible();
      expect(screen.getByText(`table:searchAcceleration.${detail}`)).toBeVisible();
      if (action) {
        expect(await screen.findByText(`table:searchAcceleration.${action}`)).toBeVisible();
      }
      for (const absent of ['enable', 'disable', 'resetOff'].filter((item) => item !== action)) {
        expect(screen.queryByText(`table:searchAcceleration.${absent}`)).toBeNull();
      }
      expect(api.getTableSearchAccelerationStatus).toHaveBeenCalledWith('bse1', 'tbl1', 'summary');
      expect(api.getTablePermission).toHaveBeenCalledWith('bse1', 'tbl1');
      expect(api.getTableSearchAccelerationQuotaPreview).not.toHaveBeenCalled();
      expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
    }
  );

  it('keeps the setting off after the table ceases to qualify for enablement', async () => {
    api.getTableSearchAccelerationStatus.mockResolvedValueOnce(status('enabled', true));
    api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'disabling' } });
    open({ allowEnable: false });
    api.getTableSearchAccelerationStatus.mockResolvedValue(status('disabled'));
    await clickAction('disable');
    expect(await screen.findByText('table:searchAcceleration.state.disabled')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'table:searchAcceleration.enable' })).toBeNull();
    expect(api.getTableSearchAccelerationQuotaPreview).not.toHaveBeenCalled();
  });

  it.each([
    [Role.Owner, false],
    [Role.Editor, true],
    [Role.Viewer, true],
    [undefined, true],
  ] as const)('keeps role %s with table update %s read-only', async (role, canUpdate) => {
    api.getSpaceById.mockResolvedValue({ data: { role } });
    api.getTablePermission.mockResolvedValue({ data: { table: { 'table|update': canUpdate } } });
    open();
    expect(await screen.findByText('table:searchAcceleration.readOnly')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.enable')).toBeNull();
    expect(api.getTableSearchAccelerationQuotaPreview).not.toHaveBeenCalled();
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
  });

  it('recovers a failed operation through the supported off transition', async () => {
    api.getTableSearchAccelerationStatus.mockResolvedValueOnce(status('failed'));
    api.getTableSearchAccelerationStatus.mockResolvedValueOnce(status('disabling'));
    api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'disabling' } });
    open();
    await clickAction('resetOff');
    expect(api.setTableSearchAcceleration).toHaveBeenCalledWith('bse1', 'tbl1', { enabled: false });
    expect(await screen.findByText('table:searchAcceleration.state.disabling')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.enable')).toBeNull();
    expect(
      await screen.findByText('table:searchAcceleration.enable', {}, { timeout: 7500 })
    ).toBeVisible();
  }, 10_000);

  it.each(['getSpaceById', 'getTablePermission'] as const)(
    'retries a failed %s lookup before showing any write action',
    async (lookup) => {
      api[lookup].mockRejectedValueOnce(new HttpError('Unavailable', 503));
      open();
      expect(await screen.findByText('table:searchAcceleration.permissionError')).toBeVisible();
      expect(screen.queryByText('table:searchAcceleration.enable')).toBeNull();
      await userEvent.click(screen.getByText('common:actions.retry'));
      expect(await screen.findByText('table:searchAcceleration.enable')).toBeVisible();
      expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
    }
  );

  it('refetches physical status after a successful disable', async () => {
    api.getSpaceById.mockResolvedValue({ data: { role: Role.Owner } });
    api.getTableSearchAccelerationStatus.mockResolvedValueOnce(status('enabled', true));
    api.getTableSearchAccelerationStatus.mockResolvedValue(status('disabling', true));
    api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'disabling' } });
    open();
    await clickAction('disable');
    expect(api.setTableSearchAcceleration).toHaveBeenCalledWith('bse1', 'tbl1', { enabled: false });
    expect(await screen.findByText('table:searchAcceleration.state.disabling')).toBeVisible();
    expect(screen.getByText('table:searchAcceleration.disablingDetail')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.serving')).toBeNull();
    expect(api.getTableSearchAccelerationQuotaPreview).not.toHaveBeenCalled();
  });

  it('previews row impact before approval and does not write on cancel', async () => {
    api.getTableSearchAccelerationQuotaPreview.mockResolvedValue({
      data: { quota: { current: 50_000, increment: 10_000, limit: 60_000 } },
    });
    open();
    await clickAction('enable');
    expect(await screen.findByText('table:searchAcceleration.quotaPreviewTitle')).toBeVisible();
    expect(screen.getAllByText('60,000')).toHaveLength(2);
    expect(screen.getByText('50,000')).toBeVisible();
    expect(screen.getByText('10,000')).toBeVisible();
    expect(api.getTableSearchAccelerationQuotaPreview).toHaveBeenCalledWith('bse1', 'tbl1');
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(screen.queryByText('table:searchAcceleration.quotaPreviewTitle')).toBeNull();
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();

    api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'preparing' } });
    api.getTableSearchAccelerationStatus.mockResolvedValue(status('preparing'));
    await clickAction('enable');
    await clickAction('confirm');
    expect(api.setTableSearchAcceleration).toHaveBeenCalledExactlyOnceWith('bse1', 'tbl1', {
      enabled: true,
    });
    expect(await screen.findByText('table:searchAcceleration.preparingDetail')).toBeVisible();
  });

  it('requires additional explicit consent for the typed large-table challenge', async () => {
    const challenge = new HttpError('Localized message', 409, {
      reason: SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED,
    });
    api.setTableSearchAcceleration
      .mockRejectedValueOnce(challenge)
      .mockRejectedValueOnce(challenge);
    open();
    await clickAction('enable');
    expect(screen.queryByText('table:searchAcceleration.quotaPreviewTitle')).toBeNull();
    await clickAction('confirm');
    expect(await screen.findByText('table:searchAcceleration.confirmDetail')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(api.setTableSearchAcceleration).toHaveBeenCalledExactlyOnceWith('bse1', 'tbl1', {
      enabled: true,
    });
    await clickAction('enable');
    await clickAction('confirm');
    expect(await screen.findByText('table:searchAcceleration.confirmTitle')).toBeVisible();
    api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'preparing' } });
    api.getTableSearchAccelerationStatus.mockResolvedValue(status('preparing'));
    await clickAction('confirm');
    expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(3);
    expect(api.setTableSearchAcceleration).toHaveBeenLastCalledWith('bse1', 'tbl1', {
      enabled: true,
      confirmLargeTable: true,
    });
  });

  it('blocks an over-limit preview and allows rechecking after usage changes', async () => {
    api.getTableSearchAccelerationQuotaPreview.mockResolvedValueOnce({
      data: { quota: { current: 95_000, increment: 10_000, limit: 100_000 } },
    });
    open();
    await clickAction('enable');
    expect(await screen.findByText('table:searchAcceleration.quotaExceeded')).toBeVisible();
    expect(screen.getByText('105,000')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.confirm')).toBeNull();
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
    await clickAction('refreshQuota');
    const confirm = await screen.findByText('table:searchAcceleration.confirm');
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(screen.queryByText('table:searchAcceleration.quotaExceeded')).toBeNull();
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
  });

  it('keeps an unavailable preview unknown until the explicit retry succeeds', async () => {
    api.getTableSearchAccelerationQuotaPreview.mockRejectedValueOnce(new HttpError('Unknown', 503));
    open();
    await clickAction('enable');
    expect(await screen.findByText('table:searchAcceleration.quotaPreviewError')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.quotaCurrent')).toBeNull();
    expect(screen.queryByText('table:searchAcceleration.confirm')).toBeNull();
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
    await clickAction('refreshQuota');
    const confirm = await screen.findByText('table:searchAcceleration.confirm');
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(api.getTableSearchAccelerationQuotaPreview).toHaveBeenCalledTimes(2);
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
  });

  it('shows the authoritative quota denial when usage changes after the preview', async () => {
    api.getTableSearchAccelerationQuotaPreview.mockResolvedValue({
      data: { quota: { current: 80_000, increment: 11_000, limit: 100_000 } },
    });
    api.setTableSearchAcceleration.mockRejectedValue(
      new HttpError('Payment required', 402, {
        feature: 'searchAcceleration',
        reason: 'quota_exceeded',
        limit: 100000,
        current: 95000,
        increment: 11000,
      })
    );
    open();
    await clickAction('enable');
    await clickAction('confirm');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('table:searchAcceleration.quotaExceeded');
    expect(alert).toHaveTextContent(/quotaLimit\s*100,000/);
    expect(alert).toHaveTextContent(/quotaCurrent\s*95,000/);
    expect(alert).toHaveTextContent(/quotaIncrement\s*11,000/);
    expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(1);
  });

  it('lets the user retry when the switch is temporarily unavailable', async () => {
    api.setTableSearchAcceleration.mockRejectedValueOnce(new HttpError('Unavailable', 503));
    api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'preparing' } });
    open();
    await clickAction('enable');
    await clickAction('confirm');
    expect(await screen.findByText('table:searchAcceleration.unavailable')).toBeVisible();
    expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(1);
    api.getTableSearchAccelerationStatus.mockResolvedValue(status('preparing'));
    await clickAction('enable');
    await clickAction('confirm');
    expect(await screen.findByText('table:searchAcceleration.state.preparing')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(2);
  });

  it.each([
    [409, 'Another table maintenance task is in progress'],
    [409, largeTableMessage],
    [403, largeTableMessage],
    [402, 'Payment required'],
  ] as const)(
    'reports other write errors without entering large-table confirmation (%s)',
    async (code, message) => {
      api.setTableSearchAcceleration.mockRejectedValue(new HttpError(message, code));
      open();
      await clickAction('enable');
      await clickAction('confirm');
      expect(await screen.findByText('table:searchAcceleration.changeError')).toBeVisible();
      expect(screen.queryByText('table:searchAcceleration.confirmTitle')).toBeNull();
      expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(1);
    }
  );

  it('offers an explicit retry when status is unavailable', async () => {
    api.getTableSearchAccelerationStatus.mockRejectedValueOnce(new HttpError('Unavailable', 503));
    open();
    expect(await screen.findByText('table:searchAcceleration.statusError')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.enable')).toBeNull();
    await userEvent.click(screen.getByText('common:actions.retry'));
    expect(await screen.findByText('table:searchAcceleration.notServing')).toBeVisible();
    expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
  });

  it('offers Continue search only when ready and waits for the user to invoke it', async () => {
    const onOpenChange = vi.fn();
    const onReady = vi.fn();
    api.getTableSearchAccelerationStatus.mockResolvedValueOnce(status('enabled', true));
    api.getSpaceById.mockResolvedValue({ data: { role: Role.Viewer } });
    open({ searchRequired: true, onReady, onOpenChange });
    expect(await screen.findByText('table:searchAcceleration.serving')).toBeVisible();
    expect(onReady).not.toHaveBeenCalled();
    await clickAction('continueSearch');
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(api.getTableSearchAccelerationQuotaPreview).not.toHaveBeenCalled();
  });

  it('does not offer Continue search before the physical snapshot is ready', async () => {
    api.getTableSearchAccelerationStatus.mockResolvedValue(status('enabled'));
    const onReady = vi.fn();
    open({ searchRequired: true, onReady });
    expect(await screen.findByText('table:searchAcceleration.enabledNotReady')).toBeVisible();
    expect(screen.queryByText('table:searchAcceleration.continueSearch')).toBeNull();
    expect(onReady).not.toHaveBeenCalled();
  });
});
