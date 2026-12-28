import type { QueryFunctionContext } from '@tanstack/react-query';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import type { IFieldVo, IRecord } from '@teable/core';
import { DateFormattingPreset, FieldType, TimeFormatting, validateCellValue } from '@teable/core';
import { ArrowRight, ChevronRight, MagicAi } from '@teable/icons';
import type {
  IGetRecordHistoryQuery,
  IItemBaseCollaboratorUser,
  IRecordHistoryItemVo,
  IRecordHistoryVo,
} from '@teable/openapi';
import { getFields, getRecordHistory, getRecordListHistory } from '@teable/openapi';
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@teable/ui-lib';
import dayjs from 'dayjs';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactQueryKeys } from '../../config';
import { useTranslation } from '../../context/app/i18n';
import {
  useCollaboratorFilterUsers,
  useFieldStaticGetter,
  useFields,
  useIsHydrated,
  useSession,
  useTableId,
} from '../../hooks';
import { useContentDir } from '../../hooks/use-content-dir';
import { createFieldInstance, type IFieldInstance } from '../../model';
import { CellValue, UserAvatar } from '../cell-value';
import { CollaboratorWithHoverCard } from '../collaborator';
import { UserOption } from '../editor';
import { BaseMultipleSelect } from '../filter/view-filter/component/base';
import type { IDateRangeValue } from '../filter/view-filter/component/filterDatePicker/DateRangePicker';
import { DateRangePicker } from '../filter/view-filter/component/filterDatePicker/DateRangePicker';
import { InfiniteTable } from '../table';
import { CopyButton } from './components';

interface IRecordCreationMetadata extends Pick<
  IRecord,
  'id' | 'createdBy' | 'createdByActorType' | 'createdByActorId'
> {
  createdTime?: string | Date;
  fields?: IRecord['fields'];
  permissions?: IRecord['permissions'];
}

interface IRecordHistoryProps {
  tableId?: string;
  recordId?: string;
  record?: IRecordCreationMetadata;
  onRecordClick?: (recordId: string) => void;
}

interface IRecordHistoryContentProps extends IRecordHistoryProps {
  tableId: string;
  contextFields?: IFieldInstance[];
}

const SUPPORTED_COPY_FIELD_TYPES = [FieldType.SingleLineText, FieldType.LongText];
const RECORD_HISTORY_TIME_FORMAT = 'YYYY/MM/DD HH:mm';

type IHistoryUser = IRecordHistoryVo['userMap'][string] | IItemBaseCollaboratorUser;

const RecordHistoryUser = ({
  userId,
  user,
  showHoverCard,
}: {
  userId: string;
  user?: IHistoryUser;
  showHoverCard?: boolean;
}) => {
  if (!user) {
    return (
      <div className="w-full truncate text-[13px] leading-5" title={userId}>
        {userId}
      </div>
    );
  }

  const { id, name, avatar, email = '' } = user;
  const aiAvatar =
    id === 'aiRobot' ? (
      <div className="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full border-2 border-amber-500">
        <MagicAi className="size-4 text-amber-500" />
      </div>
    ) : null;
  const userNode = (
    <span className="inline-flex h-6 w-full min-w-0 items-center gap-2 align-top">
      {aiAvatar ?? <UserAvatar name={name} avatar={avatar} className="size-6 shrink-0 border" />}
      <span className="min-w-0 flex-1 truncate leading-5" title={name}>
        {name}
      </span>
    </span>
  );

  return showHoverCard ? (
    <div className="flex min-h-6 w-full min-w-0 items-center">
      <CollaboratorWithHoverCard id={id} name={name} avatar={aiAvatar ?? avatar} email={email}>
        {userNode}
      </CollaboratorWithHoverCard>
    </div>
  ) : (
    userNode
  );
};

const RecordCreationSummary = ({
  record,
  creator,
  actorMap,
  fields,
}: {
  record: IRecordCreationMetadata;
  creator?: IHistoryUser;
  fields: IFieldInstance[];
  actorMap: NonNullable<IRecordHistoryVo['actorMap']>;
}) => {
  const { t } = useTranslation();
  const { user } = useSession();
  const { createdBy, createdTime } = record;
  // Readable CreatedBy cells already carry the scoped App profile, even before any edits.
  const actorField =
    record.createdByActorType === 'appUser'
      ? fields.find(
          (field) =>
            field.type === FieldType.CreatedBy && record.permissions?.read?.[field.id] !== false
        )
      : undefined;
  const actorCell = actorField && record.fields?.[actorField.id];
  const actorName =
    actorCell &&
    typeof actorCell === 'object' &&
    'id' in actorCell &&
    actorCell.id === record.createdByActorId &&
    'title' in actorCell &&
    typeof actorCell.title === 'string' &&
    actorCell.title !== actorCell.id
      ? actorCell.title
      : undefined;
  const initiator = createdBy
    ? getSecondaryInitiator(
        { createdBy, actorType: record.createdByActorType, actorId: record.createdByActorId },
        actorMap,
        t,
        actorName
      )
    : null;
  const creationDate = createdTime ? dayjs(createdTime) : undefined;
  const formattedTime = creationDate?.format(RECORD_HISTORY_TIME_FORMAT);
  return (
    <dl className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-1 border-b px-4 py-2 text-[13px]">
      {createdBy && (
        <div className="flex min-w-0 items-center gap-2">
          <dt className="shrink-0 text-muted-foreground">{t('field.title.createdBy')}</dt>
          <dd className="min-w-0">
            <RecordHistoryUser
              userId={createdBy}
              user={creator ?? (user?.id === createdBy ? user : undefined)}
            />
            {initiator && (
              <div
                className="truncate text-xs leading-4 text-muted-foreground"
                title={initiator.title}
              >
                {initiator.label}
              </div>
            )}
          </dd>
        </div>
      )}
      {creationDate && (
        <div className="flex items-center gap-2">
          <dt className="text-muted-foreground">{t('field.title.createdTime')}</dt>
          <dd>
            <time
              className="flex min-h-6 items-center text-[13px] tabular-nums leading-5"
              dateTime={creationDate.isValid() ? creationDate.toISOString() : undefined}
              title={formattedTime}
            >
              {formattedTime}
            </time>
          </dd>
        </div>
      )}
    </dl>
  );
};

const getSecondaryInitiator = (
  row: Pick<IRecordHistoryItemVo, 'createdBy' | 'actorType' | 'actorId'>,
  actorMap: NonNullable<IRecordHistoryVo['actorMap']>,
  t: ReturnType<typeof useTranslation>['t'],
  profileName?: string
): { label: string; title: string } | null => {
  const { createdBy, actorType, actorId } = row;
  if (!actorType || !actorId) return null;
  if (actorType === 'user' && actorId === createdBy) return null;

  const actor = actorMap[`${actorType}:${actorId}`] ?? null;
  const actorLabel = t('expandRecord.recordHistory.actor') || 'Initiator';
  const actorTypeLabel = t(`expandRecord.recordHistory.actorTypes.${actorType}`) || actorType;
  const fallbackIdentity = `${actorTypeLabel} · ${actorId}`;
  const actorName = profileName?.trim() || actor?.name?.trim();

  if (actorName) {
    return {
      label: `${actorLabel}: ${actorName}`,
      title: `${actorLabel}: ${actorName} (${fallbackIdentity})`,
    };
  }

  return {
    label: `${actorLabel}: ${fallbackIdentity}`,
    title: `${actorLabel}: ${fallbackIdentity}`,
  };
};

const stringifyCellValue = (value: unknown): string => {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => stringifyCellValue(item))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const text = record.title ?? record.name ?? record.email ?? record.id;
    if (typeof text === 'string') return text;
  }
  return JSON.stringify(value);
};

// keep the overflow popover consistent with the chips: a deleted linked record
// shows the "record deleted" label instead of its stale title
const getLinkCellTooltipText = (
  value: unknown,
  deletedRecordIds: string[],
  deletedLabel: string
): string => {
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  return items
    .map((item) => {
      const { id, title } = (item ?? {}) as { id?: string; title?: string };
      return id && deletedRecordIds.includes(id) ? deletedLabel : title;
    })
    .filter(Boolean)
    .join(', ');
};

const CellValueWithTooltip = (props: {
  field: IFieldInstance;
  value: unknown;
  tooltipText?: string;
  copyText?: string;
  deletedRecordIds?: string[];
}) => {
  const { field, value, tooltipText, copyText, deletedRecordIds } = props;
  const { t } = useTranslation();
  const [isOverflow, setIsOverflow] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const isTextField = field.type === FieldType.SingleLineText || field.type === FieldType.LongText;

  const checkOverflow = useCallback(() => {
    const element = contentRef.current;
    if (!element) return;
    setIsOverflow(
      element.scrollHeight > element.clientHeight + 1 ||
        element.scrollWidth > element.clientWidth + 1
    );
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(checkOverflow);
    return () => window.cancelAnimationFrame(frame);
  }, [checkOverflow, tooltipText, value]);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;

    const observer = new ResizeObserver(checkOverflow);
    observer.observe(element);

    return () => {
      observer.unobserve(element);
    };
  }, [checkOverflow]);

  const content = (
    <div ref={contentRef} className="line-clamp-6 min-h-6 py-0.5">
      {isTextField ? (
        <div className="w-full whitespace-pre-wrap break-words text-[13px] leading-5 [overflow-wrap:anywhere]">
          {tooltipText}
        </div>
      ) : (
        <div className="flex min-h-5 w-full items-center">
          <CellValue
            value={value}
            field={field}
            className="max-w-full"
            deletedRecordIds={deletedRecordIds}
          />
        </div>
      )}
    </div>
  );
  const shouldShowFullButton = Boolean(tooltipText && isOverflow);

  return (
    <div className="group relative size-full min-w-0">
      {content}
      {shouldShowFullButton && (
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="mt-1 block text-[13px] text-muted-foreground hover:text-foreground"
              onClick={(e) => e.stopPropagation()}
            >
              {t('hidden.showAll')}
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="bottom"
            collisionPadding={16}
            className="w-[400px] max-w-[calc(100vw-32px)] p-0"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="max-h-[50vh] min-h-20 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words p-4 text-[13px] leading-5"
              onWheel={(e) => e.stopPropagation()}
            >
              {tooltipText}
            </div>
          </PopoverContent>
        </Popover>
      )}
      {copyText && (
        <CopyButton
          text={copyText}
          size="icon-xs"
          variant="outline"
          className="absolute end-0 top-0 opacity-0 shadow-sm  transition-opacity duration-200 group-hover:opacity-100 dark:!bg-[#333333]"
          onClick={(e) => e.stopPropagation()}
        />
      )}
    </div>
  );
};

interface IRecordHistoryFieldOption {
  value: string;
  label: string;
  field: IFieldInstance;
}

interface IRecordHistoryUserOption {
  value: string;
  label: string;
  email: string;
  avatar?: string | null;
}

interface IRecordHistoryFilterBarProps {
  fields: IFieldInstance[];
  users: IItemBaseCollaboratorUser[];
  fieldIds: string[];
  createdByIds: string[];
  dateRange: IDateRangeValue | null;
  onFieldIdsChange: (value: string[]) => void;
  onCreatedByIdsChange: (value: string[]) => void;
  onDateRangeChange: (value: IDateRangeValue | null) => void;
  onUserSearch: (value: string) => void;
  onReset: () => void;
}

const RecordHistoryFilterBar = (props: IRecordHistoryFilterBarProps) => {
  const {
    fields,
    users,
    fieldIds,
    createdByIds,
    dateRange,
    onFieldIdsChange,
    onCreatedByIdsChange,
    onDateRangeChange,
    onUserSearch,
    onReset,
  } = props;
  const { t } = useTranslation();
  const getFieldStatic = useFieldStaticGetter();

  const fieldOptions = useMemo<IRecordHistoryFieldOption[]>(
    () =>
      fields.map((field) => ({
        value: field.id,
        label: field.name,
        field,
      })),
    [fields]
  );

  const userOptions = useMemo<IRecordHistoryUserOption[]>(
    () =>
      users.map((user) => ({
        value: user.id,
        label: user.name,
        email: user.email,
        avatar: user.avatar,
      })),
    [users]
  );

  const renderFieldOption = useCallback(
    (option: IRecordHistoryFieldOption) => {
      const { field } = option;
      const { Icon } = getFieldStatic(field.type, {
        isLookup: field.isLookup,
        isConditionalLookup: field.isConditionalLookup,
        hasAiConfig: Boolean(field.aiConfig),
      });
      return (
        <div className="flex min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0" />
          <span className="truncate" title={option.label}>
            {option.label}
          </span>
        </div>
      );
    },
    [getFieldStatic]
  );

  const renderFieldDisplay = useCallback(
    (option: IRecordHistoryFieldOption) => {
      const { field } = option;
      const { Icon } = getFieldStatic(field.type, {
        isLookup: field.isLookup,
        isConditionalLookup: field.isConditionalLookup,
        hasAiConfig: Boolean(field.aiConfig),
      });
      return (
        <div className="flex h-6 max-w-32 items-center gap-1.5 rounded bg-secondary px-2 text-xs">
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">{option.label}</span>
        </div>
      );
    },
    [getFieldStatic]
  );

  const renderUserOption = useCallback((option: IRecordHistoryUserOption) => {
    return (
      <UserOption
        className="w-full gap-2 truncate"
        avatar={option.avatar}
        name={option.label}
        email={option.email}
      />
    );
  }, []);

  const renderUserDisplay = useCallback((option: IRecordHistoryUserOption) => {
    return (
      <div className="flex h-6 max-w-32 items-center gap-1.5 rounded bg-secondary pe-2 ps-1 text-xs">
        <UserAvatar name={option.label} avatar={option.avatar} className="size-5" />
        <span className="truncate">{option.label}</span>
      </div>
    );
  }, []);

  const hasFilter = fieldIds.length > 0 || createdByIds.length > 0 || dateRange != null;

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-background px-4 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-4">
        <BaseMultipleSelect
          value={fieldIds}
          options={fieldOptions}
          onSelect={onFieldIdsChange}
          displayRender={renderFieldDisplay}
          optionRender={renderFieldOption}
          className="h-8 w-44"
          popoverClassName="w-64"
          placeholderClassName="text-xs"
          placeholder={t('expandRecord.recordHistory.allFields')}
          notFoundText={t('common.noRecords')}
          modal
        />
        <BaseMultipleSelect
          value={createdByIds}
          options={userOptions}
          onSelect={onCreatedByIdsChange}
          displayRender={renderUserDisplay}
          optionRender={renderUserOption}
          onSearch={onUserSearch}
          className="h-8 w-44"
          popoverClassName="w-72"
          placeholderClassName="text-xs"
          placeholder={t('expandRecord.recordHistory.allUsers')}
          notFoundText={t('common.noRecords')}
          modal
        />
        <DateRangePicker
          value={dateRange}
          onChange={onDateRangeChange}
          placeholder={t('expandRecord.recordHistory.filterTime')}
          options={{
            formatting: {
              date: DateFormattingPreset.Asian,
              time: TimeFormatting.None,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          }}
          className="h-8 w-52 text-xs"
          modal
        />
      </div>
      {hasFilter && (
        <Button variant="outline" size="sm" onClick={onReset}>
          {t('expandRecord.recordHistory.clearFilter')}
        </Button>
      )}
    </div>
  );
};

const RecordHistoryContent = (props: IRecordHistoryContentProps) => {
  const { recordId, record, onRecordClick, tableId, contextFields } = props;
  const creationRecord = recordId && record?.id === recordId ? record : undefined;
  const creatorId = creationRecord?.createdBy;
  const { t } = useTranslation();
  const isHydrated = useIsHydrated();
  const getFieldStatic = useFieldStaticGetter();
  const contentDir = useContentDir();

  const [userMap, setUserMap] = useState<IRecordHistoryVo['userMap']>({});
  const [actorMap, setActorMap] = useState<NonNullable<IRecordHistoryVo['actorMap']>>({});
  const [fieldIds, setFieldIds] = useState<string[]>([]);
  const [createdByIds, setCreatedByIds] = useState<string[]>([]);
  const [dateRange, setDateRange] = useState<IDateRangeValue | null>(null);
  const [selectedUserMap, setSelectedUserMap] = useState<Record<string, IItemBaseCollaboratorUser>>(
    {}
  );
  const { users, setUserSearch, lookupUser } = useCollaboratorFilterUsers({
    selectedIds: createdByIds,
    userMap: selectedUserMap,
    lookupUserId: creatorId,
  });

  const shouldFetchFields = contextFields == null;

  const { data: fetchedFields } = useQuery({
    queryKey: ReactQueryKeys.fieldList(tableId),
    queryFn: ({ queryKey }) => getFields(queryKey[1]).then((res) => res.data),
    enabled: Boolean(shouldFetchFields && tableId),
  });

  const targetFields = useMemo(
    () => contextFields ?? fetchedFields?.map((field) => createFieldInstance(field)),
    [contextFields, fetchedFields]
  );
  const visibleFields = useMemo(
    () => targetFields?.filter((field) => field.canReadFieldRecord) ?? [],
    [targetFields]
  );

  const historyQuery = useMemo<IGetRecordHistoryQuery | undefined>(
    () => ({
      ...(fieldIds.length ? { fieldIds } : {}),
      ...(createdByIds.length ? { createdByIds } : {}),
      ...(dateRange?.exactDate ? { startDate: dateRange.exactDate } : {}),
      ...(dateRange?.exactDateEnd ? { endDate: dateRange.exactDateEnd } : {}),
    }),
    [createdByIds, dateRange?.exactDate, dateRange?.exactDateEnd, fieldIds]
  );

  const queryFn = async ({
    queryKey,
    pageParam,
  }: QueryFunctionContext<
    ReturnType<typeof ReactQueryKeys.getRecordHistory>,
    string | undefined
  >) => {
    const recordId = queryKey[2] as string | undefined;
    const query = queryKey[3] as IGetRecordHistoryQuery | undefined;
    const res = recordId
      ? await getRecordHistory(queryKey[1] as string, recordId, {
          ...query,
          cursor: pageParam,
        })
      : await getRecordListHistory(queryKey[1] as string, {
          ...query,
          cursor: pageParam,
        });
    setUserMap((prev) => ({ ...prev, ...res.data.userMap }));
    setActorMap((prev) => ({ ...prev, ...res.data.actorMap }));
    return res.data;
  };

  const { data, isFetching, isLoading, hasNextPage, fetchNextPage } = useInfiniteQuery({
    queryKey: ReactQueryKeys.getRecordHistory(tableId, recordId, historyQuery),
    queryFn,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  const allRows = useMemo(
    () => (data ? data.pages.flatMap((page) => page.historyList) : []),
    [data]
  );

  const columns: ColumnDef<IRecordHistoryItemVo>[] = useMemo(() => {
    const actionVisible = !recordId && onRecordClick;
    const renderHistoryCell = (
      cell: IRecordHistoryItemVo['before'] | IRecordHistoryItemVo['after']
    ) => {
      const fieldVo = {
        ...(cell.meta as IFieldVo),
        options: (cell.meta as IFieldVo).options ?? {},
      };
      let field: IFieldInstance | undefined;
      try {
        field = createFieldInstance(fieldVo);
      } catch {
        field = undefined;
      }
      const validatedCellValue = validateCellValue(fieldVo, cell.data);
      const cellValue = validatedCellValue.success ? validatedCellValue.data : undefined;
      const canCopy = SUPPORTED_COPY_FIELD_TYPES.includes(fieldVo.type);
      const copyText = typeof cellValue === 'string' ? cellValue : undefined;
      let tooltipText: string;
      if (cell.deletedRecordIds?.length) {
        tooltipText = getLinkCellTooltipText(
          cellValue,
          cell.deletedRecordIds,
          t('common.recordDeleted')
        );
      } else if (field) {
        try {
          tooltipText = field.cellValue2String(cellValue);
        } catch {
          tooltipText = stringifyCellValue(cellValue);
          field = undefined;
        }
      } else {
        tooltipText = stringifyCellValue(cellValue);
      }

      return (
        <Fragment>
          {cellValue != null ? (
            field ? (
              <CellValueWithTooltip
                value={cellValue}
                field={field}
                tooltipText={tooltipText}
                copyText={canCopy ? copyText : undefined}
                deletedRecordIds={cell.deletedRecordIds}
              />
            ) : (
              <div className="line-clamp-6 min-h-6 py-0.5 text-[13px] leading-5">{tooltipText}</div>
            )
          ) : (
            <span className="flex min-h-6 items-center text-muted-foreground">
              {t('common.empty')}
            </span>
          )}
        </Fragment>
      );
    };

    const tableColumns: ColumnDef<IRecordHistoryItemVo>[] = [
      {
        accessorKey: 'createdTime',
        header: t('expandRecord.recordHistory.createdTime'),
        size: 160,
        minSize: 160,
        cell: ({ row }) => {
          const createdTime = row.getValue<string>('createdTime');
          const createdDate = dayjs(createdTime);
          const formattedTime = createdDate.format(RECORD_HISTORY_TIME_FORMAT);
          return (
            <div
              className="flex min-h-6 items-center text-[13px] tabular-nums leading-5"
              title={formattedTime}
            >
              {formattedTime}
            </div>
          );
        },
      },
      {
        accessorKey: 'createdBy',
        header: t('expandRecord.recordHistory.createdBy'),
        size: 180,
        minSize: 180,
        cell: ({ row }) => {
          const createdBy = row.getValue<string>('createdBy');
          const user = userMap[createdBy];
          const initiator = getSecondaryInitiator(row.original, actorMap, t);
          const initiatorNode = initiator ? (
            <div
              className="w-full truncate text-xs leading-4 text-muted-foreground"
              title={initiator.title}
            >
              {initiator.label}
            </div>
          ) : null;

          return (
            <div className="flex min-h-6 w-full min-w-0 flex-col justify-center gap-0.5">
              <RecordHistoryUser userId={createdBy} user={user} showHoverCard />
              {initiatorNode}
            </div>
          );
        },
      },
      {
        accessorKey: 'field',
        header: t('noun.field'),
        size: 116,
        minSize: 116,
        cell: ({ row }) => {
          const after = row.getValue<IRecordHistoryItemVo['after']>('after');
          const { name: fieldName, type: fieldType } = after.meta;
          const { Icon } = getFieldStatic(fieldType, {
            isLookup: after.meta.isLookup,
            isConditionalLookup: after.meta.isConditionalLookup,
            hasAiConfig: false,
          });
          return (
            <div className="flex min-h-6 w-full min-w-0 items-center gap-x-1">
              <Icon className="size-4 shrink-0" />
              <TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      dir={contentDir}
                      className="min-w-0 flex-1 truncate text-[13px] leading-5"
                    >
                      {fieldName}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-[400px] break-words">
                    <span dir={contentDir}>{fieldName}</span>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          );
        },
      },
      {
        accessorKey: 'before',
        header: t('expandRecord.recordHistory.before'),
        size: Number.MAX_SAFE_INTEGER,
        minSize: 150,
        cell: ({ row }) => {
          const after = row.getValue<IRecordHistoryItemVo['after']>('after');
          if (after.meta.type === FieldType.Button) {
            return (
              <div className="flex min-h-6 w-full min-w-0 items-center leading-5 text-muted-foreground">
                -
              </div>
            );
          }
          const before = row.getValue<IRecordHistoryItemVo['before']>('before');
          return renderHistoryCell(before);
        },
      },
      {
        accessorKey: 'arrow',
        header: '',
        size: 32,
        minSize: 32,
        cell: () => {
          return (
            <div className="-mx-4 flex min-h-6 w-[calc(100%+2rem)] items-center justify-center">
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
            </div>
          );
        },
      },
      {
        accessorKey: 'after',
        header: t('expandRecord.recordHistory.after'),
        size: Number.MAX_SAFE_INTEGER,
        minSize: 150,
        cell: ({ row }) => {
          const after = row.getValue<IRecordHistoryItemVo['after']>('after');
          if (after.meta.type === FieldType.Button) {
            return (
              <div className="flex min-h-6 w-full min-w-0 items-center leading-5">
                {t('expandRecord.recordHistory.buttonClicked')}
              </div>
            );
          }
          return renderHistoryCell(after);
        },
      },
    ];

    if (actionVisible) {
      tableColumns.push({
        accessorKey: 'recordId',
        header: t('common.actions'),
        size: 136,
        minSize: 136,
        cell: ({ row }) => {
          const recordId = row.getValue<string>('recordId');
          return (
            <div className="flex min-h-6 w-full items-center pe-4">
              <Button
                size="xs"
                variant="ghost"
                className="h-6 gap-1 border border-transparent bg-transparent pe-1 font-normal hover:border-border hover:bg-background"
                onClick={() => onRecordClick(recordId)}
              >
                {t('expandRecord.recordHistory.viewRecord')}
                <ChevronRight className="size-4 text-muted-foreground" />
              </Button>
            </div>
          );
        },
      });
    }

    return tableColumns;
  }, [recordId, userMap, actorMap, t, getFieldStatic, onRecordClick, contentDir]);

  const fetchNextPageInner = useCallback(() => {
    if (!isFetching && hasNextPage) {
      fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetching]);

  const resetFilter = useCallback(() => {
    setFieldIds([]);
    setCreatedByIds([]);
    setDateRange(null);
    setUserSearch('');
  }, [setUserSearch]);

  if (!isHydrated) return null;

  return (
    <div className="flex size-full flex-col overflow-hidden">
      <RecordHistoryFilterBar
        fields={visibleFields}
        users={users}
        fieldIds={fieldIds}
        createdByIds={createdByIds}
        dateRange={dateRange}
        onFieldIdsChange={(value) => setFieldIds(value)}
        onCreatedByIdsChange={(value) => {
          setCreatedByIds(value);
          setSelectedUserMap((prev) => {
            const next = { ...prev };

            users.forEach((user) => {
              if (value.includes(user.id)) {
                next[user.id] = user;
              }
            });

            Object.keys(next).forEach((id) => {
              if (!value.includes(id)) {
                delete next[id];
              }
            });

            return next;
          });
        }}
        onDateRangeChange={setDateRange}
        onUserSearch={setUserSearch}
        onReset={resetFilter}
      />
      {creationRecord && (creatorId || creationRecord.createdTime) && (
        <RecordCreationSummary
          record={creationRecord}
          actorMap={actorMap}
          fields={visibleFields}
          creator={lookupUser ?? (creatorId ? userMap[creatorId] : undefined)}
        />
      )}
      <InfiniteTable
        rows={allRows}
        columns={columns}
        className="min-h-0 flex-1 [&_table]:table-fixed [&_td]:items-start [&_td]:py-3 [&_tr]:leading-5"
        fetchNextPage={fetchNextPageInner}
        isLoading={isLoading}
      />
    </div>
  );
};

const RecordHistoryWithFieldContext = (props: Omit<IRecordHistoryProps, 'tableId'>) => {
  const tableId = useTableId() as string;
  const fields = useFields({ withHidden: true });

  return <RecordHistoryContent {...props} tableId={tableId} contextFields={fields} />;
};

export const RecordHistory = (props: IRecordHistoryProps) => {
  if (props.tableId) {
    return <RecordHistoryContent {...props} tableId={props.tableId} />;
  }

  return <RecordHistoryWithFieldContext {...props} />;
};
