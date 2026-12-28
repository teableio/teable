import { AlertCircle, CheckCircle2, ChevronDown } from '@teable/icons';
import { Spin } from '@teable/ui-lib/base';
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Progress,
} from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import type { Ref } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { tableConfig } from '@/features/i18n/table.config';

export type SelectionActionDialogStatus = 'running' | 'success' | 'partial' | 'error';
export type SelectionActionDialogMode = 'confirm' | 'progress';
export type SelectionActionDialogPhase =
  | 'preparing'
  | 'guarding'
  | 'processing'
  | 'publishing'
  | 'finalizing';

export interface ISelectionActionDialogProgress {
  phase: 'preparing' | 'processing';
  batchIndex: number;
  totalCount: number;
  completedCount: number;
  batchCompletedCount: number;
}

export interface ISelectionActionDialogSummary {
  totalCount: number;
  completedCount: number;
  completedRecordIds: string[];
}

export interface ISelectionActionDialogError {
  phase: SelectionActionDialogPhase;
  batchIndex: number;
  totalCount: number;
  completedCount: number;
  recordIds: string[];
  message: string;
}

type SelectionActionDialogTranslation = (
  key: string,
  options?: Record<string, number | string>
) => string;

type SelectionActionDialogConfig = {
  confirmTitleKey: string;
  confirmDescriptionKey: string;
  confirmActionKey: string;
  runningTitleKey: string;
  successTitleKey: string;
  failedTitleKey: string;
  completedWithIssuesTitleKey: string;
  issuesDescriptionKey: string;
  issuesDescriptionSuffix?: string;
  runningDescriptionKeys: {
    preparing: string;
    processing: string;
  };
  streamKeyPrefix: string;
  phaseKeyOverrides?: Partial<Record<SelectionActionDialogPhase, string>>;
  confirmButtonVariant?: 'default' | 'destructive';
  // focus the confirm button on open so Enter confirms instead of cancelling
  autoFocusConfirm?: boolean;
};

type InterpolatedProgressAnchor = {
  completedCount: number;
  anchorAt: number;
  nextBatchCount: number;
  predictedBatchDurationMs: number;
};

const PROGRESS_INTERPOLATION_TICK_MS = 100;
const MIN_PREDICTED_BATCH_DURATION_MS = 1000;
const MAX_PREDICTED_BATCH_DURATION_MS = 30000;
const ELAPSED_TIME_HIGH_PRECISION_MS = 10000;
const ELAPSED_TIME_MEDIUM_PRECISION_MS = 60000;
const ELAPSED_TIME_LOW_PRECISION_MS = 10 * 60 * 1000;
const SUCCESS_AUTO_DISMISS_DELAY_MS = 3000;

const clampPredictedBatchDuration = (durationMs: number) =>
  Math.min(MAX_PREDICTED_BATCH_DURATION_MS, Math.max(MIN_PREDICTED_BATCH_DURATION_MS, durationMs));

const getElapsedTimeTickMs = (elapsedMs: number) => {
  if (elapsedMs < ELAPSED_TIME_HIGH_PRECISION_MS) {
    return 50;
  }

  if (elapsedMs < ELAPSED_TIME_MEDIUM_PRECISION_MS) {
    return 200;
  }

  if (elapsedMs < ELAPSED_TIME_LOW_PRECISION_MS) {
    return 1000;
  }

  return 5000;
};

const formatElapsedTime = (elapsedMs: number) => {
  if (elapsedMs < ELAPSED_TIME_HIGH_PRECISION_MS) {
    return `${(elapsedMs / 1000).toFixed(2)}s`;
  }

  if (elapsedMs < ELAPSED_TIME_MEDIUM_PRECISION_MS) {
    return `${(elapsedMs / 1000).toFixed(1)}s`;
  }

  const totalSeconds = Math.floor(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
};

const useInterpolatedSelectionActionProgress = ({
  open,
  mode,
  progress,
  resolvedStatus,
  isPreparing,
  exactCompletedCount,
}: {
  open: boolean;
  mode: SelectionActionDialogMode;
  progress: ISelectionActionDialogProgress | null;
  resolvedStatus: SelectionActionDialogStatus;
  isPreparing: boolean;
  exactCompletedCount: number;
}) => {
  const [displayedCompletedCount, setDisplayedCompletedCount] = useState(exactCompletedCount);
  const [anchor, setAnchor] = useState<InterpolatedProgressAnchor | null>(null);
  const processingStartedAtRef = useRef<number | null>(null);
  const lastAnchorRef = useRef<InterpolatedProgressAnchor | null>(null);
  const lastProgressSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || mode !== 'progress' || resolvedStatus !== 'running') {
      processingStartedAtRef.current = null;
      lastAnchorRef.current = null;
      lastProgressSignatureRef.current = null;
      setAnchor(null);
      setDisplayedCompletedCount(exactCompletedCount);
      return;
    }

    if (!progress) {
      processingStartedAtRef.current = null;
      lastAnchorRef.current = null;
      lastProgressSignatureRef.current = null;
      setAnchor(null);
      setDisplayedCompletedCount(exactCompletedCount);
      return;
    }

    if (isPreparing) {
      if (processingStartedAtRef.current == null) {
        processingStartedAtRef.current = Date.now();
      }
      lastAnchorRef.current = null;
      lastProgressSignatureRef.current = null;
      setAnchor(null);
      setDisplayedCompletedCount(exactCompletedCount);
      return;
    }

    if (processingStartedAtRef.current == null) {
      processingStartedAtRef.current = Date.now();
    }

    const signature = [
      progress.phase,
      progress.batchIndex,
      progress.completedCount,
      progress.batchCompletedCount,
      progress.totalCount,
    ].join(':');

    if (lastProgressSignatureRef.current === signature) {
      return;
    }

    lastProgressSignatureRef.current = signature;
    setDisplayedCompletedCount(progress.completedCount);

    if (progress.completedCount <= 0) {
      return;
    }

    const now = Date.now();
    const previousAnchor = lastAnchorRef.current;
    const previousCompletedCount = previousAnchor?.completedCount ?? 0;
    const observedBatchCount = Math.max(
      progress.batchCompletedCount || progress.completedCount - previousCompletedCount,
      1
    );
    const elapsedSincePreviousAnchor =
      previousAnchor?.anchorAt != null
        ? now - previousAnchor.anchorAt
        : now - (processingStartedAtRef.current ?? now);
    const nextBatchCount = Math.max(
      0,
      Math.min(progress.totalCount - progress.completedCount, observedBatchCount)
    );
    const nextAnchor: InterpolatedProgressAnchor = {
      completedCount: progress.completedCount,
      anchorAt: now,
      nextBatchCount,
      predictedBatchDurationMs: clampPredictedBatchDuration(elapsedSincePreviousAnchor),
    };

    lastAnchorRef.current = nextAnchor;
    setAnchor(nextAnchor);
  }, [exactCompletedCount, isPreparing, mode, open, progress, resolvedStatus]);

  useEffect(() => {
    if (
      !open ||
      mode !== 'progress' ||
      resolvedStatus !== 'running' ||
      isPreparing ||
      !anchor ||
      anchor.nextBatchCount <= 0
    ) {
      return;
    }

    const timer = window.setInterval(() => {
      const elapsed = Date.now() - anchor.anchorAt;
      const predictedAdvance = Math.floor(
        (elapsed / anchor.predictedBatchDurationMs) * anchor.nextBatchCount
      );
      const nextDisplayedCompletedCount = Math.min(
        anchor.completedCount + anchor.nextBatchCount - 1,
        anchor.completedCount + predictedAdvance
      );

      setDisplayedCompletedCount((previousCount) =>
        Math.max(previousCount, anchor.completedCount, nextDisplayedCompletedCount)
      );
    }, PROGRESS_INTERPOLATION_TICK_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [anchor, isPreparing, mode, open, resolvedStatus]);

  return useMemo(
    () => Math.max(displayedCompletedCount, exactCompletedCount),
    [displayedCompletedCount, exactCompletedCount]
  );
};

const useAdaptiveElapsedTimeLabel = ({
  open,
  mode,
  resolvedStatus,
}: {
  open: boolean;
  mode: SelectionActionDialogMode;
  resolvedStatus: SelectionActionDialogStatus;
}) => {
  const [startAt, setStartAt] = useState<number | null>(null);
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    if (!open || mode !== 'progress') {
      setStartAt(null);
      setNow(null);
      return;
    }

    if (resolvedStatus === 'running') {
      const startedAt = startAt ?? Date.now();
      if (startAt == null) {
        setStartAt(startedAt);
      }
      setNow(Date.now());
      return;
    }

    if (startAt != null && now == null) {
      setNow(Date.now());
    }
  }, [mode, now, open, resolvedStatus, startAt]);

  useEffect(() => {
    if (!open || mode !== 'progress' || resolvedStatus !== 'running' || startAt == null) {
      return;
    }

    const tick = () => {
      const currentNow = Date.now();
      setNow(currentNow);
      const timer = window.setTimeout(tick, getElapsedTimeTickMs(currentNow - startAt));
      timerRef.current = timer;
    };

    const timerRef = { current: 0 as number | undefined };
    timerRef.current = window.setTimeout(tick, getElapsedTimeTickMs(Date.now() - startAt));

    return () => {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, [mode, open, resolvedStatus, startAt]);

  return useMemo(() => {
    if (startAt == null) {
      return null;
    }

    const effectiveNow = now ?? Date.now();
    return formatElapsedTime(Math.max(0, effectiveNow - startAt));
  }, [now, startAt]);
};

const getPhaseLabel = (
  t: SelectionActionDialogTranslation,
  config: SelectionActionDialogConfig,
  phase: SelectionActionDialogPhase
) => {
  const phaseKey = config.phaseKeyOverrides?.[phase] ?? phase;
  return t(`${config.streamKeyPrefix}.phaseLabel.${phaseKey}`);
};

const getDialogTitle = (
  t: SelectionActionDialogTranslation,
  config: SelectionActionDialogConfig,
  status: SelectionActionDialogStatus
) => {
  if (status === 'partial') {
    return t(config.completedWithIssuesTitleKey);
  }

  if (status === 'success') {
    return t(config.successTitleKey);
  }

  if (status === 'error') {
    return t(config.failedTitleKey);
  }

  return t(config.runningTitleKey);
};

const getDialogDescription = (
  t: SelectionActionDialogTranslation,
  config: SelectionActionDialogConfig,
  status: SelectionActionDialogStatus,
  latestError: string | undefined,
  progressPhase?: 'preparing' | 'processing'
) => {
  if (status === 'partial') {
    const description = t(config.issuesDescriptionKey);
    return config.issuesDescriptionSuffix
      ? `${description} ${config.issuesDescriptionSuffix}`
      : description;
  }

  if (status === 'error') {
    return latestError ? null : t(config.failedTitleKey);
  }

  if (status === 'success') {
    return null;
  }

  if (progressPhase === 'preparing') {
    return t(config.runningDescriptionKeys.preparing);
  }

  return t(config.runningDescriptionKeys.processing);
};

const resolveDialogStatus = (
  status: SelectionActionDialogStatus | null,
  summary: ISelectionActionDialogSummary | null,
  hasErrors: boolean
): SelectionActionDialogStatus =>
  status ?? (summary ? (hasErrors ? 'partial' : 'success') : hasErrors ? 'error' : 'running');

const getDialogProgressState = ({
  mode,
  progress,
  summary,
  errors,
  status,
  confirmRecordCount,
  t,
  config,
}: {
  mode: SelectionActionDialogMode;
  progress: ISelectionActionDialogProgress | null;
  summary: ISelectionActionDialogSummary | null;
  errors: ISelectionActionDialogError[];
  status: SelectionActionDialogStatus | null;
  confirmRecordCount?: number;
  t: SelectionActionDialogTranslation;
  config: SelectionActionDialogConfig;
}) => {
  const totalCount = summary?.totalCount ?? progress?.totalCount ?? confirmRecordCount ?? 0;
  const completedCount = summary?.completedCount ?? progress?.completedCount ?? 0;
  const percent =
    totalCount > 0 ? Math.min(100, Math.round((completedCount / totalCount) * 100)) : 0;
  const hasErrors = errors.length > 0;
  const resolvedStatus = resolveDialogStatus(status, summary, hasErrors);
  const progressPhase = progress?.phase ?? 'preparing';
  const isPreparing = resolvedStatus === 'running' && progressPhase === 'preparing';
  const latestError = errors.at(-1)?.message;

  return {
    totalCount,
    completedCount,
    percent,
    resolvedStatus,
    progressPhase,
    isPreparing,
    canDismiss: mode === 'confirm' || resolvedStatus !== 'running',
    title:
      mode === 'confirm' ? t(config.confirmTitleKey) : getDialogTitle(t, config, resolvedStatus),
    description:
      mode === 'confirm'
        ? t(config.confirmDescriptionKey, {
            recordCount: confirmRecordCount ?? 0,
          })
        : getDialogDescription(t, config, resolvedStatus, latestError, progress?.phase),
    displayPercent: isPreparing
      ? 0
      : resolvedStatus === 'running'
        ? Math.max(percent, totalCount > 0 ? 2 : 0)
        : percent,
    statusSummaryLabel: getDialogStatusSummaryLabel(
      t,
      config,
      resolvedStatus,
      progressPhase,
      errors.length
    ),
  };
};

const getDialogStatusSummaryLabel = (
  t: SelectionActionDialogTranslation,
  config: SelectionActionDialogConfig,
  status: SelectionActionDialogStatus,
  progressPhase: SelectionActionDialogPhase,
  errorCount: number
) => {
  if (status === 'running') {
    return getPhaseLabel(t, config, progressPhase);
  }

  if (status === 'partial') {
    return t(`${config.streamKeyPrefix}.issuesBadge`, { count: errorCount });
  }

  if (status === 'error') {
    return t(config.failedTitleKey);
  }

  return t(config.successTitleKey);
};

const getProgressIndicatorClassName = (status: SelectionActionDialogStatus) => {
  if (status === 'partial') {
    return 'bg-amber-500 transition-[transform] duration-500 ease-out';
  }

  if (status === 'error') {
    return 'bg-destructive transition-[transform] duration-500 ease-out';
  }

  return 'bg-foreground transition-[transform] duration-500 ease-out';
};

const getDisplayedProgressState = ({
  mode,
  resolvedStatus,
  isPreparing,
  totalCount,
  completedCount,
  interpolatedCompletedCount,
}: {
  mode: SelectionActionDialogMode;
  resolvedStatus: SelectionActionDialogStatus;
  isPreparing: boolean;
  totalCount: number;
  completedCount: number;
  interpolatedCompletedCount: number;
}) => {
  const displayedCompletedCount =
    mode === 'progress' && resolvedStatus === 'running' && !isPreparing
      ? interpolatedCompletedCount
      : completedCount;
  const percent =
    totalCount > 0
      ? Math.min(100, Math.round((displayedCompletedCount / totalCount) * 100))
      : resolvedStatus === 'success'
        ? 100
        : 0;
  const displayPercent =
    mode === 'progress' && resolvedStatus === 'running' && isPreparing
      ? 0
      : resolvedStatus === 'running'
        ? Math.max(percent, totalCount > 0 ? 2 : 0)
        : percent;

  return { displayedCompletedCount, percent, displayPercent };
};

const getStatusAccentClassName = (status: SelectionActionDialogStatus) => {
  if (status === 'success') {
    return 'text-emerald-600 dark:text-emerald-500';
  }

  if (status === 'partial') {
    return 'text-amber-500 dark:text-amber-400';
  }

  if (status === 'error') {
    return 'text-destructive';
  }

  return 'text-muted-foreground';
};

const SelectionActionStatusIcon = ({ status }: { status: SelectionActionDialogStatus }) => {
  if (status === 'success') {
    return <CheckCircle2 className="size-5 shrink-0 text-emerald-600 dark:text-emerald-500" />;
  }

  if (status === 'partial') {
    return <AlertCircle className="size-5 shrink-0 text-amber-500 dark:text-amber-400" />;
  }

  if (status === 'error') {
    return <AlertCircle className="size-5 shrink-0 text-destructive" />;
  }

  return <Spin className="size-4 shrink-0 text-muted-foreground" />;
};

const SelectionActionChunkErrorDetails = ({
  config,
  errors,
}: {
  config: SelectionActionDialogConfig;
  errors: ISelectionActionDialogError[];
}) => {
  const { t: translate } = useTranslation(tableConfig.i18nNamespaces);
  const t = translate as unknown as SelectionActionDialogTranslation;
  if (!errors.length) {
    return null;
  }

  return (
    <Collapsible className="rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-3">
      <CollapsibleTrigger className="group flex w-full items-center justify-between gap-4 text-start text-sm text-foreground">
        <div>
          <div className="font-medium">{t(`${config.streamKeyPrefix}.chunkFailureTitle`)}</div>
          <div className="mt-1 text-xs text-muted-foreground">
            {t(`${config.streamKeyPrefix}.chunkFailureSummary`, {
              count: errors.length,
            })}
          </div>
        </div>
        <ChevronDown className="size-4 shrink-0 text-destructive transition-transform duration-300 ease-out group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-3 space-y-2">
        {errors.map((error, index) => (
          <div
            key={`${error.batchIndex}-${index}-${error.message}`}
            className="rounded-md border border-border bg-background p-3"
          >
            <div className="flex items-center justify-between gap-3 text-xs text-destructive">
              <span className="font-medium">
                {error.batchIndex >= 0
                  ? t(`${config.streamKeyPrefix}.chunkLabel`, {
                      index: error.batchIndex + 1,
                    })
                  : getPhaseLabel(t, config, error.phase)}
              </span>
              <span>
                {t(`${config.streamKeyPrefix}.rowsLabel`, {
                  count: error.recordIds.length,
                })}
              </span>
            </div>
            <div className="mt-2 whitespace-pre-wrap break-words text-sm text-foreground">
              {error.message}
            </div>
            {error.recordIds.length ? (
              <div className="mt-1 whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground">
                {error.recordIds.join(', ')}
              </div>
            ) : null}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
};

const SelectionActionConfirmContent = ({
  confirmButtonRef,
  onConfirm,
  onOpenChange,
  config,
  t,
}: {
  confirmButtonRef?: Ref<HTMLButtonElement>;
  onConfirm?: () => void;
  onOpenChange?: (open: boolean) => void;
  config: SelectionActionDialogConfig;
  t: SelectionActionDialogTranslation;
}) => {
  return (
    <DialogFooter className="px-5 pb-4 sm:justify-end">
      <Button size="sm" variant="secondary" onClick={() => onOpenChange?.(false)}>
        {t('common:actions.cancel')}
      </Button>
      <Button
        ref={confirmButtonRef}
        size="sm"
        variant={config.confirmButtonVariant ?? 'default'}
        onClick={() => onConfirm?.()}
      >
        {t(config.confirmActionKey)}
      </Button>
    </DialogFooter>
  );
};

const SelectionActionProgressContent = ({
  config,
  t,
  percent,
  displayPercent,
  isPreparing,
  formattedCompletedCount,
  formattedTotalCount,
  showProgressCount,
  statusSummaryLabel,
  resolvedStatus,
  errors,
  canDismiss,
  onOpenChange,
  elapsedTimeLabel,
}: {
  config: SelectionActionDialogConfig;
  t: SelectionActionDialogTranslation;
  percent: number;
  displayPercent: number;
  isPreparing: boolean;
  formattedCompletedCount: string;
  formattedTotalCount: string;
  showProgressCount: boolean;
  statusSummaryLabel: string;
  resolvedStatus: SelectionActionDialogStatus;
  errors: ISelectionActionDialogError[];
  canDismiss: boolean;
  onOpenChange?: (open: boolean) => void;
  elapsedTimeLabel: string | null;
}) => {
  return (
    <>
      <div className="rounded-lg border p-4">
        <div className="flex items-center justify-between gap-4">
          <div className={`text-sm font-medium ${getStatusAccentClassName(resolvedStatus)}`}>
            {statusSummaryLabel}
          </div>
          {!isPreparing ? (
            <div className="text-sm font-medium tabular-nums text-foreground">{percent}%</div>
          ) : null}
        </div>

        {isPreparing ? (
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
            <div className="size-full bg-foreground/10 motion-safe:animate-pulse" />
          </div>
        ) : (
          <Progress
            value={displayPercent}
            className="mt-3 h-1.5 bg-surface"
            indicatorClassName={getProgressIndicatorClassName(resolvedStatus)}
          />
        )}

        {!isPreparing ? (
          <div className="mt-3 flex items-center justify-between gap-3 text-[13px] text-muted-foreground">
            {showProgressCount ? (
              <div className="tabular-nums">
                <span className="font-medium text-foreground">{formattedCompletedCount}</span>
                <span> / {formattedTotalCount}</span>
              </div>
            ) : (
              <div />
            )}
            {elapsedTimeLabel ? <div className="tabular-nums">{elapsedTimeLabel}</div> : null}
          </div>
        ) : null}
      </div>

      <SelectionActionChunkErrorDetails config={config} errors={errors} />

      {canDismiss ? (
        <DialogFooter className="sm:justify-end">
          <Button size="sm" variant="secondary" onClick={() => onOpenChange?.(false)}>
            {t('common:actions.close')}
          </Button>
        </DialogFooter>
      ) : null}
    </>
  );
};

export const SelectionActionProgressDialog = ({
  open,
  mode,
  progress,
  summary,
  errors,
  status,
  confirmRecordCount,
  onConfirm,
  onOpenChange,
  config,
}: {
  open: boolean;
  mode: SelectionActionDialogMode;
  progress: ISelectionActionDialogProgress | null;
  summary: ISelectionActionDialogSummary | null;
  errors: ISelectionActionDialogError[];
  status: SelectionActionDialogStatus | null;
  confirmRecordCount?: number;
  onConfirm?: () => void;
  onOpenChange?: (open: boolean) => void;
  config: SelectionActionDialogConfig;
}) => {
  const { t: translate } = useTranslation(tableConfig.i18nNamespaces);
  const t = translate as unknown as SelectionActionDialogTranslation;
  const {
    totalCount,
    completedCount,
    resolvedStatus,
    isPreparing,
    canDismiss,
    title,
    description,
    statusSummaryLabel,
  } = getDialogProgressState({
    mode,
    progress,
    summary,
    errors,
    status,
    confirmRecordCount,
    t,
    config,
  });
  const interpolatedCompletedCount = useInterpolatedSelectionActionProgress({
    open,
    mode,
    progress,
    resolvedStatus,
    isPreparing,
    exactCompletedCount: completedCount,
  });
  const { displayedCompletedCount, percent, displayPercent } = getDisplayedProgressState({
    mode,
    resolvedStatus,
    isPreparing,
    totalCount,
    completedCount,
    interpolatedCompletedCount,
  });
  const elapsedTimeLabel = useAdaptiveElapsedTimeLabel({
    open,
    mode,
    resolvedStatus,
  });

  // Use ref to avoid restarting the auto-dismiss timer when the parent re-renders with a new callback
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    if (!open || mode !== 'progress' || resolvedStatus !== 'success') {
      return;
    }

    const timer = window.setTimeout(() => {
      onOpenChangeRef.current?.(false);
    }, SUCCESS_AUTO_DISMISS_DELAY_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [mode, open, resolvedStatus]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!canDismiss) {
      return;
    }

    onOpenChange?.(nextOpen);
  };
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const preventDialogDismiss = (event: { preventDefault: () => void }) => {
    if (!canDismiss) {
      event.preventDefault();
    }
  };
  const formattedCompletedCount = displayedCompletedCount.toLocaleString();
  const formattedTotalCount = totalCount.toLocaleString();
  const showProgressCount = !(resolvedStatus === 'success' && totalCount === 0);
  const contentKey = `${mode}-${mode === 'confirm' ? 'confirm' : resolvedStatus}`;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        closeable={canDismiss}
        className="gap-0 overflow-hidden p-0 sm:max-w-[480px]"
        onEscapeKeyDown={preventDialogDismiss}
        onInteractOutside={preventDialogDismiss}
        onOpenAutoFocus={(event) => {
          if (mode !== 'confirm' || !config.autoFocusConfirm) return;
          event.preventDefault();
          confirmButtonRef.current?.focus();
        }}
      >
        <DialogHeader
          className={mode === 'confirm' ? 'p-4 pe-12 text-start' : 'border-b p-4 pe-12 text-start'}
        >
          <DialogTitle className="flex items-center gap-2 text-lg font-semibold leading-7 text-foreground">
            {mode === 'progress' ? <SelectionActionStatusIcon status={resolvedStatus} /> : null}
            <span>{title}</span>
          </DialogTitle>
          {description ? (
            <DialogDescription className="max-w-md text-sm text-muted-foreground">
              {description}
            </DialogDescription>
          ) : null}
        </DialogHeader>

        {mode === 'confirm' ? (
          <SelectionActionConfirmContent
            confirmButtonRef={confirmButtonRef}
            onConfirm={onConfirm}
            onOpenChange={onOpenChange}
            config={config}
            t={t}
          />
        ) : (
          <div
            key={contentKey}
            className="space-y-4 p-4 motion-safe:duration-200 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1"
          >
            <SelectionActionProgressContent
              config={config}
              t={t}
              percent={percent}
              displayPercent={displayPercent}
              isPreparing={isPreparing}
              formattedCompletedCount={formattedCompletedCount}
              formattedTotalCount={formattedTotalCount}
              showProgressCount={showProgressCount}
              statusSummaryLabel={statusSummaryLabel}
              resolvedStatus={resolvedStatus}
              errors={errors}
              canDismiss={canDismiss}
              onOpenChange={onOpenChange}
              elapsedTimeLabel={elapsedTimeLabel}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
