import type { IFieldInstance } from '@teable/sdk';
import type { ComputeActivityFieldClient, IComputeActivityState } from '@teable/sdk/hooks';
import { useComputeActivity, useFields, useFieldStaticGetter } from '@teable/sdk/hooks';
import { Badge, Button, Popover, PopoverContent, PopoverTrigger } from '@teable/ui-lib/shadcn';
import { CircleAlert, Clock3, Loader2 } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import { useEffect, useId, useState, type ComponentType, type SVGProps } from 'react';

const configuredDelayMs = Number(process.env.NEXT_PUBLIC_COMPUTE_ACTIVITY_DELAY_MS);
const COMPUTE_DELAY_MS =
  Number.isFinite(configuredDelayMs) && configuredDelayMs > 0 ? configuredDelayMs : 60_000;

const COMPUTED_CELL_VALUE_MAX_BYTES_CODE = 'validation.limit.computed_cell_value_max_bytes';
const FORMULA_COMPILE_CODES: Record<string, true> = {
  'validation.limit.formula_compile_nodes_max': true,
  'validation.limit.formula_compile_depth_max': true,
  'validation.limit.formula_reference_depth_max': true,
  'validation.limit.formula_bindings_max': true,
  'validation.limit.formula_compile_bytes_max': true,
  'validation.limit.formula_sql_bytes_max': true,
};
const COMPUTED_RESOURCE_LIMIT_CODE = 'computed.resource_limit';
const STAGE_DEPTH_EXHAUSTED_CODE = 'computed.stage_depth_exhausted';

const FieldActivityErrorText = ({
  lastError,
}: {
  lastError: ComputeActivityFieldClient['lastError'];
}) => {
  const { t } = useTranslation('table');
  if (!lastError) return t('computeActivity.calculationFailed');
  if (lastError.code === COMPUTED_CELL_VALUE_MAX_BYTES_CODE) {
    const attempted = lastError.context?.attempted;
    const max = lastError.context?.max;
    return t('computeActivity.cellValueTooLarge', {
      attempted: typeof attempted === 'number' ? attempted : '?',
      max: typeof max === 'number' ? max : '?',
    });
  }
  if (Object.hasOwn(FORMULA_COMPILE_CODES, lastError.code ?? ''))
    return t('computeActivity.formulaLimit');
  if (lastError.code === COMPUTED_RESOURCE_LIMIT_CODE) return t('computeActivity.resourceLimit');
  if (lastError.code === STAGE_DEPTH_EXHAUSTED_CODE)
    return t('computeActivity.stageDepthExhausted');
  return t('computeActivity.calculationFailed');
};

type ActivityItem = { field: IFieldInstance; meta: ComputeActivityFieldClient };

const formatCount = (value: number, locale: string) => new Intl.NumberFormat(locale).format(value);

const FieldActivityStatus = ({
  status,
  paused,
  stale,
}: {
  status: ComputeActivityFieldClient['status'];
  paused?: boolean;
  stale?: boolean;
}) => {
  const { t } = useTranslation('table');

  if (paused && (status === 'running' || status === 'queued')) {
    return <span className="text-xs text-muted-foreground">{t('computeActivity.paused')}</span>;
  }
  if (status === 'running') {
    if (stale) {
      return (
        <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <Clock3 className="size-3" />
          {t('computeActivity.calculating')}
        </span>
      );
    }
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-blue-600 dark:text-blue-500">
        <Loader2 className="size-3 animate-spin" />
        {t('computeActivity.calculating')}
      </span>
    );
  }
  if (status === 'queued') {
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
        <Clock3 className="size-3" /> {t('computeActivity.waiting')}
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-red-600 dark:text-red-500">
        <CircleAlert className="size-3" /> {t('computeActivity.failed')}
      </span>
    );
  }
  return null;
};

const getProgressPercent = (meta: ComputeActivityFieldClient) => {
  const progress = meta.status === 'running' ? meta.batchProgress : undefined;
  return progress && progress.total > 1
    ? Math.round((progress.completed / progress.total) * 100)
    : undefined;
};

const FieldReliabilityWarning = ({ meta }: { meta: ComputeActivityFieldClient }) => {
  const { t } = useTranslation('table');
  if (!meta.reliability?.unresolvedCount || meta.status === 'failed') return null;
  const key = 'computeActivity.resultsNotUpdated';
  return <p className="text-xs text-amber-600 dark:text-amber-500">{t(key)}</p>;
};

const FieldActivityRow = ({
  item,
  Icon,
  paused,
  stale,
}: {
  item: ActivityItem;
  paused?: boolean;
  stale?: boolean;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
}) => {
  const { t, i18n } = useTranslation('table');
  const { field, meta } = item;
  const progressPercent = getProgressPercent(meta);

  return (
    <div className="flex items-center gap-3 p-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-card text-muted-foreground">
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-center justify-between gap-3">
          <span className="truncate text-sm font-medium text-foreground">{field.name}</span>
          <FieldActivityStatus status={meta.status} paused={paused} stale={stale} />
        </div>

        <FieldReliabilityWarning meta={meta} />
        {meta.status === 'failed' ? (
          <p className="line-clamp-2 text-xs text-red-600 dark:text-red-500">
            <FieldActivityErrorText lastError={meta.lastError} />
          </p>
        ) : meta.estimatedDirtyRecords || progressPercent != null ? (
          <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
            {meta.estimatedDirtyRecords
              ? t('computeActivity.records', {
                  count: meta.estimatedDirtyRecords,
                  formattedCount: formatCount(
                    meta.estimatedDirtyRecords,
                    i18n.resolvedLanguage ?? i18n.language
                  ),
                })
              : null}
            {progressPercent != null ? (
              <span className="ms-auto shrink-0 text-muted-foreground">{progressPercent}%</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
};

const ActivityGroup = ({
  label,
  items,
  getIcon,
  paused,
  stale,
}: {
  label: string;
  items: ActivityItem[];
  paused?: boolean;
  stale?: boolean;
  getIcon: (field: IFieldInstance) => ComponentType<SVGProps<SVGSVGElement>>;
}) => {
  if (!items.length) return null;
  return (
    <section className="space-y-2">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label} · {items.length}
      </div>
      <div className="divide-y divide-border overflow-hidden rounded-md border bg-transparent dark:bg-white/5">
        {items.map((item) => {
          const Icon = getIcon(item.field);
          return (
            <FieldActivityRow
              key={item.field.id}
              item={item}
              Icon={Icon}
              paused={paused}
              stale={stale}
            />
          );
        })}
      </div>
    </section>
  );
};

const getActivityStatusKey = (state: {
  paused?: boolean;
  unknownImpact: boolean;
  pendingIssue: boolean;
  hasFailedFields: boolean;
  observationUnavailable: boolean;
  delayed: boolean;
}) => {
  if (state.paused) return 'computeActivity.paused' as const;
  if (state.unknownImpact) return 'computeActivity.unknownImpact' as const;
  if (state.pendingIssue) return 'computeActivity.resultsNotUpdated' as const;
  if (state.hasFailedFields) return undefined;
  if (state.observationUnavailable) return 'computeActivity.statusUnavailable' as const;
  if (state.delayed) return 'computeActivity.delayed' as const;
  return undefined;
};

const ActivityTriggerIcon = ({
  showLiveCalculating,
  paused,
  statusKey,
}: {
  showLiveCalculating: boolean;
  paused?: boolean;
  statusKey?: string;
}) => {
  if (showLiveCalculating && !paused) {
    return <Loader2 className="size-3.5 animate-spin text-blue-600 dark:text-blue-500" />;
  }
  if (statusKey === 'computeActivity.statusUnavailable') {
    return <Clock3 className="size-3.5 text-muted-foreground" />;
  }
  return <CircleAlert className="size-3.5 text-red-600 dark:text-red-500" />;
};

// Observation loss is not evidence of a calculation failure. Show it only
// inside the details of known activity, never as a standalone warning.
const ActivityStatusMessage = ({
  observationState,
  isFetching,
  refetch,
}: Pick<IComputeActivityState, 'observationState' | 'isFetching' | 'refetch'>) => {
  const { t } = useTranslation('table');
  const descriptionId = useId();
  if (observationState !== 'syncing' && observationState !== 'unavailable') return null;
  const message =
    observationState === 'syncing'
      ? t('computeActivity.statusSyncing')
      : t('computeActivity.statusUnavailable');
  const description =
    observationState === 'syncing'
      ? t('computeActivity.statusSyncingDescription')
      : t('computeActivity.statusUnavailableDescription');

  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <p role="status" aria-describedby={descriptionId}>
        {message}
      </p>
      <p id={descriptionId}>{description}</p>
      <Button variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
        {t('computeActivity.refreshStatus')}
      </Button>
    </div>
  );
};

const useVisibilityClock = () => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 15_000);
    return () => clearInterval(timer);
  }, []);
  return now;
};

const getReadableActivityItems = (
  fields: IFieldInstance[],
  fieldMetaById: IComputeActivityState['fieldMetaById']
): ActivityItem[] =>
  fields.flatMap((field) => {
    if (field.canReadFieldRecord === false) return [];
    const meta = fieldMetaById[field.id];
    if (!meta) return [];
    if (meta.status === 'idle' && !(meta.reliability?.unresolvedCount ?? 0)) return [];
    return [{ field, meta }];
  });

const getOldestActiveTimestamp = (items: ActivityItem[]) =>
  items.reduce((oldest, { meta }) => {
    const started = Date.parse(meta.queuedAt ?? meta.startedAt ?? '');
    return Number.isFinite(started) ? Math.min(oldest, started) : oldest;
  }, Infinity);

const getActivityToolbarPresentation = ({
  running,
  queued,
  failedCount,
  paused,
  unknownImpact,
  pendingIssue,
  observationUnavailable,
  now,
}: {
  running: ActivityItem[];
  queued: ActivityItem[];
  failedCount: number;
  paused?: boolean;
  unknownImpact: boolean;
  pendingIssue: boolean;
  observationUnavailable: boolean;
  now: number;
}) => {
  const activeCount = running.length + queued.length;
  const oldestActive = getOldestActiveTimestamp([...running, ...queued]);
  const delayed = !paused && !observationUnavailable && now - oldestActive > COMPUTE_DELAY_MS;
  const statusKey = getActivityStatusKey({
    paused,
    unknownImpact,
    pendingIssue,
    hasFailedFields: failedCount > 0,
    observationUnavailable: observationUnavailable && activeCount > 0,
    delayed,
  });
  const showLiveCalculating = activeCount > 0 && !observationUnavailable;
  const useFailedFallback = !showLiveCalculating && failedCount > 0;
  return {
    statusKey,
    delaySeconds: Math.max(0, Math.floor((now - oldestActive) / 1000)),
    showLiveCalculating,
    summaryKey: useFailedFallback
      ? ('computeActivity.failedSummary' as const)
      : ('computeActivity.calculatingSummary' as const),
    summaryCount: useFailedFallback ? failedCount : activeCount,
    ariaLabelKey: useFailedFallback
      ? ('computeActivity.fieldCalculationsFailed' as const)
      : ('computeActivity.fieldsCalculating' as const),
    showPopoverStatusMessage:
      Boolean(statusKey) && statusKey !== 'computeActivity.statusUnavailable',
  };
};

/** Current, permission-readable compute activity for the mounted table. */
export const ComputeActivityPanel = () => {
  const { t } = useTranslation('table');
  const { fieldMetaById, diagnostics, observationState, isFetching, refetch } =
    useComputeActivity();
  const now = useVisibilityClock();
  const fields = useFields({ withHidden: true, withDenied: true });
  const fieldStaticGetter = useFieldStaticGetter();
  const getIcon = (field: IFieldInstance) =>
    fieldStaticGetter(field.type, {
      isLookup: field.isLookup,
      isConditionalLookup: field.isConditionalLookup,
      hasAiConfig: Boolean(field.aiConfig),
    }).Icon;
  const currentItems = getReadableActivityItems(fields, fieldMetaById);
  const running = currentItems.filter((item) => item.meta.status === 'running');
  const queued = currentItems.filter((item) => item.meta.status === 'queued');
  const failed = currentItems.filter((item) => item.meta.status === 'failed');
  const unresolved = currentItems.filter(
    (item) => (item.meta.reliability?.unresolvedCount ?? 0) > 0
  );
  const unknownImpact =
    diagnostics?.reliability?.scopeComplete === false &&
    diagnostics.reliability.unresolvedCount > 0;
  const pendingIssue = unresolved.length > 0;
  const inactiveUnresolved = unresolved.filter((item) => item.meta.status === 'idle');
  const paused = diagnostics?.pause?.effective || diagnostics?.executionState === 'paused';
  const observationUnavailable = observationState === 'unavailable';
  const presentation = getActivityToolbarPresentation({
    running,
    queued,
    failedCount: failed.length,
    paused,
    unknownImpact,
    pendingIssue,
    observationUnavailable,
    now,
  });
  let statusMessage: string | undefined;
  if (presentation.statusKey === 'computeActivity.delayed') {
    statusMessage = t(presentation.statusKey, { seconds: presentation.delaySeconds });
  } else if (presentation.statusKey) {
    statusMessage = t(presentation.statusKey);
  }
  const summary = t(presentation.summaryKey, { count: presentation.summaryCount });
  const ariaLabel = t(presentation.ariaLabelKey, { count: presentation.summaryCount });
  const popoverStatusMessage = presentation.showPopoverStatusMessage ? statusMessage : undefined;
  const showStaleHint = observationUnavailable && currentItems.length > 0;

  // Access was refused (401/403): there is no status this user may see or refresh.
  if (observationState === 'denied') return null;
  if (!currentItems.length && !statusMessage) return null;

  return (
    <div className="shrink-0">
      <Popover>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2"
            aria-label={statusMessage ?? ariaLabel}
          >
            <ActivityTriggerIcon
              showLiveCalculating={presentation.showLiveCalculating}
              paused={paused}
              statusKey={presentation.statusKey}
            />
            <span className="hidden @xl/toolbar:inline">{statusMessage ?? summary}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="flex max-h-[min(32rem,70vh)] w-96 flex-col overflow-hidden p-0"
        >
          <div className="shrink-0 px-4 pt-4">
            <div className="mb-3 flex items-center gap-2">
              <div className="font-medium text-foreground">
                {t('computeActivity.currentCalculations')}
              </div>
              <Badge
                variant="secondary"
                className="h-5 shrink-0 px-1.5 py-0 font-normal text-muted-foreground"
              >
                {t('computeActivity.thisTableOnly')}
              </Badge>
            </div>
          </div>
          <div className="min-h-0 overflow-y-auto px-4 pb-4">
            <div className="space-y-4">
              {popoverStatusMessage ? (
                <p className="text-xs text-muted-foreground">{popoverStatusMessage}</p>
              ) : null}
              <ActivityStatusMessage
                observationState={observationState}
                isFetching={isFetching}
                refetch={refetch}
              />
              {showStaleHint ? (
                <p className="text-xs text-muted-foreground">
                  {t('computeActivity.snapshotMayBeStale')}
                </p>
              ) : null}
              <ActivityGroup
                label={t('computeActivity.calculatingNow')}
                items={running}
                paused={paused}
                stale={observationUnavailable}
                getIcon={getIcon}
              />
              <ActivityGroup
                label={t('computeActivity.waiting')}
                items={queued}
                paused={paused}
                stale={observationUnavailable}
                getIcon={getIcon}
              />
              <ActivityGroup label={t('computeActivity.failed')} items={failed} getIcon={getIcon} />
              <ActivityGroup
                label={t('computeActivity.resultsNotUpdated')}
                items={inactiveUnresolved}
                getIcon={getIcon}
              />
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
};
