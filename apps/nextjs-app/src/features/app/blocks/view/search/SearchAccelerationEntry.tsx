import type { ITableSearchAccelerationStatusVo } from '@teable/openapi';
import { useTable } from '@teable/sdk/hooks';
import { Button } from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { useState } from 'react';
import {
  TableSearchAccelerationDialog,
  useAccelerationPermissions,
  useAccelerationStatus,
} from '../../base/base-side-bar/TableSearchAccelerationDialog';

interface ISearchAccelerationEntryProps {
  id: string;
  denied: boolean;
  checkError: boolean;
  stillRequired: boolean;
  continuing: boolean;
  member?: { baseId: string; spaceId: string; tableId: string };
  share: boolean;
  onContinue?: () => void;
}

export function SearchAccelerationEntry({
  id,
  denied,
  checkError,
  stillRequired,
  continuing,
  member,
  share,
  onContinue,
}: ISearchAccelerationEntryProps) {
  const { t } = useTranslation(['table']);
  return (
    <div className="absolute inset-x-0 top-full z-30 mt-1 space-y-2 rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-md">
      {denied && (
        <p id={id} role="alert" className="font-medium">
          {t('table:searchAcceleration.required')}
        </p>
      )}
      {member ? (
        <MemberSearchAccelerationEntry
          {...member}
          id={denied ? undefined : id}
          checkError={checkError}
          stillRequired={stillRequired}
          continuing={continuing}
          onContinue={onContinue}
        />
      ) : (
        <>
          {!denied && (
            <p id={id} role="status" className="font-medium">
              {t(
                share
                  ? 'table:searchAcceleration.shareSearchUnavailable'
                  : 'table:searchAcceleration.tableSearchUnavailable'
              )}
            </p>
          )}
          <p className="text-muted-foreground">
            {t(
              share
                ? 'table:searchAcceleration.requiredShare'
                : 'table:searchAcceleration.contactAdmin'
            )}
          </p>
          <SearchContinuationButton
            continuing={continuing}
            checkError={checkError}
            onContinue={onContinue}
          />
        </>
      )}
      {checkError && <p role="status">{t('table:searchAcceleration.unavailable')}</p>}
    </div>
  );
}

function SearchContinuationButton({
  continuing,
  checkError,
  onContinue,
}: {
  continuing: boolean;
  checkError: boolean;
  onContinue?: () => void;
}) {
  const { t } = useTranslation(['table']);
  if (!onContinue) return null;
  return (
    <Button size="xs" disabled={continuing} onClick={onContinue}>
      {t(
        checkError
          ? 'table:searchAcceleration.retryStatus'
          : 'table:searchAcceleration.continueSearch'
      )}
    </Button>
  );
}

interface IMemberSearchAccelerationEntryProps {
  baseId: string;
  tableId: string;
  spaceId: string;
  id?: string;
  checkError: boolean;
  stillRequired: boolean;
  continuing: boolean;
  onContinue?: () => void;
}

function MemberSearchAccelerationEntry(props: IMemberSearchAccelerationEntryProps) {
  const { baseId, tableId, spaceId, id, continuing, checkError, onContinue } = props;
  const { t } = useTranslation(['table']);
  const access = useAccelerationPermissions(baseId, tableId, spaceId);
  return (
    <>
      {id && !access.canManage && (
        <p id={id} role="status" className="font-medium">
          {t('table:searchAcceleration.tableSearchUnavailable')}
        </p>
      )}
      {access.canManage ? (
        <SearchAccelerationRecovery {...props} />
      ) : access.accessError ? (
        <div className="space-y-2">
          <p aria-live="polite">{t('table:searchAcceleration.permissionError')}</p>
          <Button size="xs" variant="outline" onClick={() => void access.retryAccess()}>
            {t('table:searchAcceleration.retryPermission')}
          </Button>
        </div>
      ) : access.readOnly ? (
        <p className="text-muted-foreground">{t('table:searchAcceleration.contactAdmin')}</p>
      ) : null}
      {!access.canManage && (access.readOnly || access.accessError) && (
        <SearchContinuationButton
          continuing={continuing}
          checkError={checkError}
          onContinue={onContinue}
        />
      )}
    </>
  );
}

function getRecoveryCopy(
  state: ITableSearchAccelerationStatusVo['intentState'] | undefined,
  ready: boolean,
  stillRequired: boolean,
  statusError: boolean
) {
  const details = {
    preparing: 'preparingDetail',
    enabled: ready ? undefined : 'enabledNotReady',
    disabling: 'disablingDetail',
    failed: 'failedDetail',
    disabled: undefined,
  } as const;
  const detail = statusError ? 'statusError' : state && details[state];
  if (state === 'disabled') return { heading: 'largeTableRequired', detail } as const;
  if (ready && !stillRequired) return { heading: 'serving', detail } as const;
  return { heading: 'tableSearchUnavailable', detail } as const;
}

function SearchAccelerationRecovery({
  baseId,
  tableId,
  spaceId,
  id,
  checkError,
  stillRequired,
  continuing,
  onContinue,
}: IMemberSearchAccelerationEntryProps) {
  const { t } = useTranslation(['table']);
  const [open, setOpen] = useState(false);
  const tableName = useTable()?.name ?? '';
  const status = useAccelerationStatus(baseId, tableId, true);
  const data = status.isSuccess ? status.data : undefined;
  const state = data?.intentState;
  const ready = state === 'enabled' && Boolean(data?.serving);
  const { heading, detail } = getRecoveryCopy(state, ready, stillRequired, status.isError);
  const canContinue = ready || checkError || state === 'disabled';
  const showStatusRetry = !checkError && status.isError;
  const showSetup = state === 'disabled' || state === 'failed';
  const setupLabel = state === 'failed' ? 'manageForSearch' : 'enableForSearch';

  return (
    <>
      {id && (
        <p id={id} role="status" className="font-medium">
          {t(`table:searchAcceleration.${heading}`)}
        </p>
      )}
      <div aria-live="polite">
        {!id && ready && (
          <p className="text-muted-foreground">{t(`table:searchAcceleration.${heading}`)}</p>
        )}
        {detail && (
          <p className="text-muted-foreground">{t(`table:searchAcceleration.${detail}`)}</p>
        )}
      </div>
      {open ? (
        <TableSearchAccelerationDialog
          baseId={baseId}
          tableId={tableId}
          spaceId={spaceId}
          tableName={tableName}
          searchRequired
          onOpenChange={setOpen}
          onReady={onContinue}
        />
      ) : (
        <>
          {canContinue && (
            <SearchContinuationButton
              continuing={continuing}
              checkError={checkError}
              onContinue={onContinue}
            />
          )}
          {showStatusRetry && (
            <Button
              size="xs"
              variant="outline"
              disabled={status.isFetching}
              onClick={() => void status.refetch()}
            >
              {t('table:searchAcceleration.retryStatus')}
            </Button>
          )}
          {showSetup && (
            <Button size="xs" disabled={status.isFetching} onClick={() => setOpen(true)}>
              {t(`table:searchAcceleration.${setupLabel}`)}
            </Button>
          )}
        </>
      )}
    </>
  );
}
