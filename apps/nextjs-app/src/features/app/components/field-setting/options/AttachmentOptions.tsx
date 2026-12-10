import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { IAttachmentFieldOptions } from '@teable/core';
import { Info } from '@teable/icons';
import type { IPublicFileStatusVo } from '@teable/openapi';
import {
  BillingProductLevel,
  getPublicFileStatus,
  PublicFileAvailability,
  retryPublicFiles,
  UsageFeatureLimit,
} from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { useBase, useField, useTableId } from '@teable/sdk/hooks';
import {
  Button,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
} from '@teable/ui-lib/shadcn';
import ms from 'ms';
import { useTranslation } from 'next-i18next';
import type { PointerEvent, SyntheticEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useUpgradeAction } from '@/features/app/components/billing/UpgradeWrapper';
import { useBaseUsage } from '@/features/app/hooks/useBaseUsage';
import { isPublicAttachmentField } from '@/features/app/hooks/usePublicFileEnabled';
import { usePublicSettingQuery } from '@/features/app/hooks/useSetting';
import { tableConfig } from '@/features/i18n/table.config';

/**
 * The settings poll the copy progress of a field saved public while they are open (no push):
 * often while files are being copied, now and then otherwise to catch new uploads. Whether it is
 * saved public comes with the loaded field, so a private one asks nothing.
 */
const COPYING_POLL_INTERVAL = ms('3s');
const IDLE_POLL_INTERVAL = ms('15s');

/** Failure reasons shown in the status line's tooltip. */
const FAILURE_REASONS_SHOWN = 5;

const PublicFileStatusLine = (props: {
  status: IPublicFileStatusVo;
  retrying: boolean;
  onRetry: () => void;
}) => {
  const { status, retrying, onRetry } = props;
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const reasons = status.failures
    .slice(0, FAILURE_REASONS_SHOWN)
    .map(({ name, error }) => `${name || '-'}: ${error}`)
    .join('\n');
  // Without the plan nothing new is copied, and the counts cannot tell those files from the
  // public ones, so only the reason shows.
  if (status.availability === PublicFileAvailability.PlanLapsed) {
    return <p className="text-xs text-warning">{t('table:field.editor.publicLinks.planLapsed')}</p>;
  }
  // No counts: they come from the cell references, which some writes (a field duplicated with
  // its values) leave out. While the space is paused the links do not open, so it does not read
  // as public; copying and failures still show, as they need a retry once the links are back.
  const paused = status.availability === PublicFileAvailability.Paused;
  const state =
    status.pending > 0
      ? t('table:field.editor.publicLinks.copying')
      : paused
        ? undefined
        : t('table:field.editor.publicLinks.status');
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {paused && <p className="text-warning">{t('table:field.editor.publicLinks.paused')}</p>}
      {(state || status.failed > 0) && (
        <p className="flex flex-wrap items-center gap-x-1">
          {state && <span>{state}</span>}
          {status.failed > 0 && (
            <>
              <span className="text-destructive" title={reasons}>
                {state ? '· ' : ''}
                {t('table:field.editor.publicLinks.failed', { count: status.failed })}
              </span>
              <Button
                variant="link"
                size="xs"
                className="h-auto p-0 text-xs"
                disabled={retrying}
                onClick={onRetry}
              >
                {t('table:field.editor.publicLinks.retry')}
              </Button>
            </>
          )}
        </p>
      )}
    </div>
  );
};

export const AttachmentOptions = (props: {
  options: Partial<IAttachmentFieldOptions> | undefined;
  onChange?: (options: Partial<IAttachmentFieldOptions>) => void;
  isLookup?: boolean;
  /** Set for a field that exists, whose copy progress the settings show. */
  fieldId?: string;
}) => {
  const { isLookup, options, onChange, fieldId } = props;
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // a mouse opens the card on hover too; a tap or a click toggles it through the popover
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const hoverDetails = (open: boolean) => (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setDetailsOpen(open), open ? 150 : 100);
  };
  const upgrade = useUpgradeAction({
    targetBillingLevel: BillingProductLevel.Pro,
    feature: UsageFeatureLimit.PublicFileEnable,
  });
  // Hidden unless the deployment publishes files, and without usage info (community edition,
  // read-only previews).
  const { data: publicSetting } = usePublicSettingQuery();
  const publicFileEnabled = publicSetting?.publicFileEnabled === true;
  const usage = useBaseUsage();
  const tableId = useTableId();
  // only the v2 engine publishes files: on v1 the switch would save without copying anything
  const onV1 = useBase()?.v2Status?.useV2 === false;
  const queryClient = useQueryClient();
  // An existing field waits for its saved state, so a public one does not flash the notice.
  const savedField = useField(fieldId);
  const savedPublic = fieldId ? savedField && isPublicAttachmentField(savedField) : false;

  const visible = !isLookup && publicFileEnabled && Boolean(usage);
  const statusKey = ReactQueryKeys.publicFileStatus(tableId ?? '', fieldId ?? '');
  const { data: status } = useQuery({
    queryKey: statusKey,
    queryFn: ({ queryKey }) =>
      getPublicFileStatus(queryKey[1], queryKey[2]).then(({ data }) => data),
    // v1 copies nothing, so there is no progress to show
    enabled: visible && !onV1 && savedPublic === true && Boolean(tableId && fieldId),
    refetchInterval: (query) =>
      query.state.data?.pending ? COPYING_POLL_INTERVAL : IDLE_POLL_INTERVAL,
  });
  const { mutate: retry, isPending: retrying } = useMutation({
    mutationFn: () => retryPublicFiles(statusKey[1], statusKey[2]),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: statusKey }),
  });

  if (!visible) {
    return null;
  }

  const isPublic = Boolean(options?.isPublic);
  const publicFileEnable = usage?.limit?.[UsageFeatureLimit.PublicFileEnable] === true;
  // Turning off is said under the switch until it is saved; what public links do floats over
  // the info icon, on hover or a click (no hover on touch screens).
  const turningOff = !onV1 && !isPublic && savedPublic === true;
  // Without the plan the switch is locked behind the upgrade prompt, unless the field is
  // already public: a space that lost the plan can still turn its links off. The info icon
  // stays outside the prompt, so the notes can be read before upgrading.
  const locked = !publicFileEnable && !isPublic && upgrade.needsUpgrade;
  const upgradeOnClick = locked
    ? (e: SyntheticEvent) => {
        e.preventDefault();
        e.stopPropagation();
        upgrade.handleUpgradeClick();
      }
    : undefined;

  const details = (
    <div className="space-y-1.5 text-xs">
      <p>{t('table:field.editor.publicLinks.description')}</p>
      <ul className="list-disc space-y-1 ps-4 text-muted-foreground">
        <li>{t('table:field.editor.publicLinks.enableBackground')}</li>
        <li>{t('table:field.editor.publicLinks.enableNoRecall')}</li>
        {publicSetting?.publicFileCreditPerGb !== undefined && (
          <li>
            {t('table:field.editor.publicLinks.enableTraffic', {
              credit: publicSetting.publicFileCreditPerGb,
            })}
          </li>
        )}
      </ul>
    </div>
  );

  return (
    <div className="form-control space-y-4 border-t pt-4">
      <div className="flex items-start gap-2">
        <span className="flex" onClickCapture={upgradeOnClick}>
          <Switch
            id="attachment-public-links"
            checked={isPublic}
            disabled={onV1 || (!publicFileEnable && !isPublic)}
            onCheckedChange={(checked) => onChange?.({ ...options, isPublic: checked })}
          />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          {/* the icon sits outside the label, whose clicks would flip the switch */}
          <div className="flex items-center gap-1">
            <Label
              htmlFor="attachment-public-links"
              className="flex items-center gap-1"
              onClickCapture={upgradeOnClick}
            >
              {t('table:field.editor.publicLinks.label')}
              {locked && upgrade.badge}
            </Label>
            <Popover open={detailsOpen} onOpenChange={setDetailsOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
                  aria-label={t('table:field.editor.publicLinks.viewDetails')}
                  // a click decides, over a hover still waiting to open or close
                  onClick={() => clearTimeout(hoverTimer.current)}
                  onPointerEnter={hoverDetails(true)}
                  onPointerLeave={hoverDetails(false)}
                >
                  <Info className="size-3.5" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                className="w-72 p-3"
                onOpenAutoFocus={(e) => e.preventDefault()}
                onPointerEnter={hoverDetails(true)}
                onPointerLeave={hoverDetails(false)}
              >
                {details}
              </PopoverContent>
            </Popover>
          </div>
          {onV1 && (
            <p className="text-xs text-warning">
              {t('table:field.editor.publicLinks.legacyEngine')}
            </p>
          )}
          {/* the progress of what is saved, while the draft still says public */}
          {!onV1 && status?.isPublic && isPublic && (
            <PublicFileStatusLine status={status} retrying={retrying} onRetry={() => retry()} />
          )}
          {turningOff && (
            <p className="text-xs text-warning">
              {t('table:field.editor.publicLinks.disableDescription')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
