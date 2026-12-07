import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { HttpError, Role } from '@teable/core';
import type {
  ITableSearchAccelerationQuotaPreviewVo,
  ITableSearchAccelerationStatusVo,
  ITableSearchAccelerationSwitchRo,
} from '@teable/openapi';
import {
  SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED,
  SEARCH_ACCELERATION_QUOTA_EXCEEDED,
  getSpaceById,
  getTablePermission,
  getTableSearchAccelerationQuotaPreview,
  getTableSearchAccelerationStatus,
  setTableSearchAcceleration,
} from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { useId, useState } from 'react';
import { z } from 'zod';
import { tableConfig } from '@/features/i18n/table.config';

interface IProps {
  baseId: string;
  tableId: string;
  tableName: string;
  spaceId: string;
  searchRequired?: boolean;
  allowEnable?: boolean;
  switchEnabled?: boolean;
  onReady?: () => void;
  onOpenChange: (open: boolean) => void;
}

const quotaExceededSchema = z.object({
  feature: z.literal('searchAcceleration'),
  reason: z.literal(SEARCH_ACCELERATION_QUOTA_EXCEEDED),
  limit: z.number(),
  current: z.number(),
  increment: z.number(),
});

function QuotaUsage({
  quota,
}: {
  quota: NonNullable<ITableSearchAccelerationQuotaPreviewVo['quota']>;
}) {
  const { t, i18n } = useTranslation(tableConfig.i18nNamespaces);
  const rows = new Intl.NumberFormat(i18n.language);
  return (
    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
      <dt>{t('table:searchAcceleration.quotaCurrent')}</dt>
      <dd className="text-end">{rows.format(quota.current)}</dd>
      <dt>{t('table:searchAcceleration.quotaIncrement')}</dt>
      <dd className="text-end">{rows.format(quota.increment)}</dd>
      <dt>{t('table:searchAcceleration.quotaAfter')}</dt>
      <dd className="text-end">{rows.format(quota.current + quota.increment)}</dd>
      <dt>{t('table:searchAcceleration.quotaLimit')}</dt>
      <dd className="text-end">{rows.format(quota.limit)}</dd>
    </dl>
  );
}

function SwitchError({ error, showQuota }: { error: unknown; showQuota: boolean }) {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  if (showQuota && error instanceof HttpError && error.status === 402) {
    const quota = quotaExceededSchema.safeParse(error.data);
    if (quota.success) {
      return (
        <div role="alert" className="flex flex-col gap-2">
          <p>{t('table:searchAcceleration.quotaExceeded')}</p>
          <QuotaUsage quota={quota.data} />
        </div>
      );
    }
  }
  return (
    <p role="alert">
      {t(
        error instanceof HttpError && error.status === 503
          ? 'table:searchAcceleration.unavailable'
          : 'table:searchAcceleration.changeError'
      )}
    </p>
  );
}

function requiresLargeTableConfirmation(error: unknown) {
  return (
    error instanceof HttpError &&
    error.status === 409 &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'reason' in error.data &&
    error.data.reason === SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED
  );
}

export function useAccelerationPermissions(baseId: string, tableId: string, spaceId: string) {
  const permission = useQuery({
    queryKey: ReactQueryKeys.getTablePermission(baseId, tableId),
    queryFn: () => getTablePermission(baseId, tableId).then((res) => res.data),
    retry: false,
    meta: { preventGlobalError: true },
  });
  const canUpdateTable = permission.isSuccess && permission.data.table['table|update'];
  const space = useQuery({
    queryKey: ReactQueryKeys.space(spaceId),
    queryFn: () => getSpaceById(spaceId).then((res) => res.data),
    enabled: canUpdateTable,
    retry: false,
    meta: { preventGlobalError: true },
  });
  const canManage =
    canUpdateTable &&
    space.isSuccess &&
    (space.data.role === Role.Owner || space.data.role === Role.Creator);
  const canWrite = canManage && !permission.isFetching && !space.isFetching;
  const accessLookup = permission.isError ? permission : space;
  const accessError =
    accessLookup.isError &&
    !(accessLookup.error instanceof HttpError && accessLookup.error.status === 403);
  const readOnly =
    !accessError && !canManage && !permission.isPending && (!canUpdateTable || !space.isPending);
  return { canManage, canWrite, readOnly, accessError, retryAccess: accessLookup.refetch };
}

const accelerationKey = (baseId: string, tableId: string) => [
  'table-search-acceleration',
  baseId,
  tableId,
];

export function useAccelerationStatus(
  baseId: string,
  tableId: string,
  recoveringSearch = false,
  enabled = true
) {
  return useQuery({
    queryKey: accelerationKey(baseId, tableId),
    queryFn: () =>
      getTableSearchAccelerationStatus(baseId, tableId, 'summary').then((res) => res.data),
    enabled,
    retry: false,
    staleTime: 10_000,
    gcTime: 10_000,
    refetchOnMount: recoveringSearch ? 'always' : true,
    refetchInterval: ({ state }) => {
      const intent = state.data?.intentState;
      const waitingForServing = recoveringSearch && intent === 'enabled' && !state.data?.serving;
      return enabled && (intent === 'preparing' || intent === 'disabling' || waitingForServing)
        ? 5000
        : false;
    },
    meta: { preventGlobalError: true },
  });
}

function describeAccelerationStatus(
  data: ITableSearchAccelerationStatusVo | undefined,
  allowEnable: boolean,
  switchEnabled: boolean,
  searchRequired: boolean | undefined
) {
  const state = data?.intentState;
  const canEnable = switchEnabled && allowEnable && state === 'disabled';
  const canDisable = switchEnabled && (state === 'enabled' || state === 'failed');
  const ready = state === 'enabled' && data?.serving === true;
  const detailKey = (() => {
    switch (state) {
      case 'preparing':
        return 'preparingDetail';
      case 'disabling':
        return 'disablingDetail';
      case 'failed':
        return allowEnable && switchEnabled ? 'failedDetail' : undefined;
      case 'enabled':
        return ready ? 'serving' : 'enabledNotReady';
      case 'disabled':
        return searchRequired ? 'required' : 'notServing';
    }
  })();
  return { state, canEnable, canDisable, ready, detailKey } as const;
}

export const TableSearchAccelerationDialog = ({
  baseId,
  tableId,
  tableName,
  spaceId,
  searchRequired,
  allowEnable = true,
  switchEnabled = true,
  onReady,
  onOpenChange,
}: IProps) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const client = useQueryClient();
  const { canManage, canWrite, readOnly, accessError, retryAccess } = useAccelerationPermissions(
    baseId,
    tableId,
    spaceId
  );
  const status = useAccelerationStatus(baseId, tableId, true);
  const [consideringEnable, setConsideringEnable] = useState(false);
  const previewId = useId();
  const data = status.isSuccess ? status.data : undefined;
  const { state, canEnable, canDisable, ready, detailKey } = describeAccelerationStatus(
    data,
    allowEnable,
    switchEnabled,
    searchRequired
  );
  const previewing = canManage && canEnable && consideringEnable;
  const quotaPreview = useQuery({
    queryKey: ['table-search-acceleration-quota-preview', baseId, tableId],
    queryFn: () => getTableSearchAccelerationQuotaPreview(baseId, tableId).then((res) => res.data),
    enabled: previewing && canWrite,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    meta: { preventGlobalError: true },
  });
  const quota = quotaPreview.isSuccess ? quotaPreview.data.quota : undefined;
  const overLimit = !!quota && quota.current + quota.increment > quota.limit;
  const change = useMutation({
    mutationFn: (request: ITableSearchAccelerationSwitchRo) =>
      setTableSearchAcceleration(baseId, tableId, request),
    retry: false,
    onSettled: (_result, error, request) => {
      if (request.confirmLargeTable || !requiresLargeTableConfirmation(error)) {
        setConsideringEnable(false);
      }
      return Promise.all([
        client.invalidateQueries({ queryKey: accelerationKey(baseId, tableId) }),
        client.invalidateQueries({ queryKey: ['table-search-admission', baseId, tableId] }),
      ]);
    },
    meta: { preventGlobalError: true },
  });
  const largeTableConfirmation =
    change.variables?.enabled === true &&
    !change.variables.confirmLargeTable &&
    requiresLargeTableConfirmation(change.error);
  const actionPending = change.isPending || status.isFetching;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('table:searchAcceleration.title')}</DialogTitle>
          <DialogDescription className="break-words">{tableName}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-sm">
          {status.isPending && <p>{t('common:actions.loading')}</p>}
          {status.isError && <p role="alert">{t('table:searchAcceleration.statusError')}</p>}
          {data && (
            <div aria-live="polite" className="flex flex-col gap-2">
              <dl className="flex justify-between gap-2">
                <dt>{t('table:searchAcceleration.stateLabel')}</dt>
                <dd className="font-medium">
                  {t(`table:searchAcceleration.state.${data.intentState}`)}
                </dd>
              </dl>
              {detailKey && (
                <p className="text-muted-foreground">
                  {t(`table:searchAcceleration.${detailKey}`)}
                </p>
              )}
              {state === 'enabled' && canManage && canDisable && (
                <p className="text-muted-foreground">
                  {t('table:searchAcceleration.disableDetail')}
                </p>
              )}
              {canManage && !switchEnabled && (
                <p className="text-muted-foreground">
                  {t('table:searchAcceleration.settingsUnavailable')}
                </p>
              )}
              {accessError && <p role="alert">{t('table:searchAcceleration.permissionError')}</p>}
              {readOnly && (
                <p className="text-muted-foreground">{t('table:searchAcceleration.readOnly')}</p>
              )}
            </div>
          )}
          {previewing && (
            <div id={previewId} className="flex flex-col gap-2 rounded-md border p-3">
              {largeTableConfirmation && (
                <p className="font-medium">{t('table:searchAcceleration.confirmTitle')}</p>
              )}
              <p>
                {t(
                  largeTableConfirmation
                    ? 'table:searchAcceleration.confirmDetail'
                    : 'table:searchAcceleration.enableDetail'
                )}
              </p>
              {quotaPreview.isFetching && <p>{t('common:actions.loading')}</p>}
              <div aria-live="polite" className="flex flex-col gap-2">
                {quotaPreview.isError && <p>{t('table:searchAcceleration.quotaPreviewError')}</p>}
                {quota && !quotaPreview.isFetching && (
                  <>
                    <p className="font-medium">{t('table:searchAcceleration.quotaPreviewTitle')}</p>
                    <QuotaUsage quota={quota} />
                    {overLimit && <p>{t('table:searchAcceleration.quotaExceeded')}</p>}
                  </>
                )}
              </div>
            </div>
          )}
          {change.isError && !previewing && (
            <SwitchError error={change.error} showQuota={canManage} />
          )}
          {change.isPending && <p role="status">{t('common:actions.loading')}</p>}
        </div>
        <DialogFooter>
          {status.isError && (
            <Button variant="outline" onClick={() => status.refetch()} disabled={status.isFetching}>
              {t('common:actions.retry')}
            </Button>
          )}
          {data && accessError && (
            <Button variant="outline" onClick={() => retryAccess()}>
              {t('common:actions.retry')}
            </Button>
          )}
          {previewing ? (
            <>
              <Button
                variant="outline"
                disabled={change.isPending}
                onClick={() => {
                  change.reset();
                  setConsideringEnable(false);
                }}
              >
                {t('common:actions.cancel')}
              </Button>
              {quotaPreview.isError || overLimit ? (
                <Button
                  disabled={!canWrite || quotaPreview.isFetching || actionPending}
                  onClick={() => quotaPreview.refetch()}
                >
                  {t('table:searchAcceleration.refreshQuota')}
                </Button>
              ) : (
                <Button
                  aria-describedby={previewId}
                  disabled={
                    !canWrite || !quotaPreview.isSuccess || quotaPreview.isFetching || actionPending
                  }
                  onClick={() =>
                    change.mutate(
                      largeTableConfirmation
                        ? { enabled: true, confirmLargeTable: true }
                        : { enabled: true }
                    )
                  }
                >
                  {t('table:searchAcceleration.confirm')}
                </Button>
              )}
            </>
          ) : (
            <>
              {canManage && canDisable && (
                <Button
                  variant="outline"
                  disabled={!canWrite || actionPending}
                  onClick={() => change.mutate({ enabled: false })}
                >
                  {t(
                    state === 'failed'
                      ? 'table:searchAcceleration.resetOff'
                      : 'table:searchAcceleration.disable'
                  )}
                </Button>
              )}
              {canManage && canEnable && (
                <Button
                  disabled={!canWrite || actionPending}
                  onClick={() => {
                    change.reset();
                    setConsideringEnable(true);
                  }}
                >
                  {t('table:searchAcceleration.enable')}
                </Button>
              )}
              {searchRequired && ready && onReady && (
                <Button
                  disabled={actionPending}
                  onClick={() => {
                    onOpenChange(false);
                    onReady();
                  }}
                >
                  {t('table:searchAcceleration.continueSearch')}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
