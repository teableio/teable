import { History, ArrowUp, ArrowDown, Link, MessageSquare, MessageSquareDot } from '@teable/icons';
import { useGridViewStore } from '@teable/sdk/components';
import { ShareViewContext } from '@teable/sdk/context/table/ShareViewContext';
import {
  useBaseId,
  useCommentPermission,
  useTableId,
  useTablePermission,
  useView,
} from '@teable/sdk/hooks';
import {
  cn,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  Input,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@teable/ui-lib/shadcn';
import { noop } from 'lodash';
import { Archive, Copy, CopyPlus, Trash } from 'lucide-react';
import { useTranslation, Trans } from 'next-i18next';
import { Fragment, useCallback, useContext, useRef, useState } from 'react';
import { useClickAway } from 'react-use';
import { useAI } from '@/features/app/hooks/useAI';
import { useArchiveUpsell } from '@/features/app/hooks/useArchiveUpsell';
import { useBaseUsage } from '@/features/app/hooks/useBaseUsage';
import { tableConfig } from '@/features/i18n/table.config';

export interface IMenuItemProps<T> {
  type: T;
  name: string;
  icon: React.ReactNode;
  hidden?: boolean;
  disabled?: boolean;
  className?: string;
  render?: React.ReactNode;
  onClick: () => void;
}

interface InsertRecordRender {
  onClick: (num: number) => void;
  icon: React.ReactElement;
  type: MenuItemType.InsertAbove | MenuItemType.InsertBelow;
}

enum MenuItemType {
  Copy = 'Copy',
  CopyLink = 'CopyLink',
  Delete = 'Delete',
  Archive = 'Archive',
  InsertAbove = 'InsertAbove',
  InsertBelow = 'InsertBelow',
  Duplicate = 'Duplicate',
  ViewHistory = 'ViewHistory',
  AddComment = 'AddComment',
  AddToChat = 'AddToChat',
}

const iconClassName = 'me-2 h-4 w-4 shrink-0';
type MenuTranslate = (key: string) => string;
type RecordMenuState = ReturnType<typeof useGridViewStore.getState>['recordMenu'];

const filterVisibleMenuItems = (items: IMenuItemProps<MenuItemType>[]) =>
  items.filter(({ hidden }) => !hidden);

const buildInsertMenuItems = ({
  t,
  isMultipleSelected,
  canCreate,
  isAutoSort,
  insertRecordFn,
}: {
  t: MenuTranslate;
  isMultipleSelected: boolean;
  canCreate: boolean;
  isAutoSort: boolean;
  insertRecordFn: (num: number, position: 'before' | 'after') => void | null;
}): IMenuItemProps<MenuItemType>[] => [
  {
    type: MenuItemType.InsertAbove,
    name: t('table:menu.insertRecordAbove'),
    icon: <ArrowUp className={iconClassName} />,
    hidden: isMultipleSelected || !canCreate,
    disabled: isAutoSort,
    render: (
      <InsertRecordRender
        onClick={(num: number) => insertRecordFn(num, 'before')}
        icon={<ArrowUp className={iconClassName} />}
        type={MenuItemType.InsertAbove}
      />
    ),
    onClick: () => {
      noop();
    },
  },
  {
    type: MenuItemType.InsertBelow,
    name: t('table:menu.insertRecordBelow'),
    icon: <ArrowDown className={iconClassName} />,
    hidden: isMultipleSelected || !canCreate,
    disabled: isAutoSort,
    render: (
      <InsertRecordRender
        onClick={(num: number) => insertRecordFn(num, 'after')}
        icon={<ArrowDown className={iconClassName} />}
        type={MenuItemType.InsertBelow}
      />
    ),
    onClick: () => {
      noop();
    },
  },
];

const buildDuplicateMenuItems = ({
  t,
  tableId,
  isMultipleSelected,
  canDuplicate,
  recordMenu,
}: {
  t: MenuTranslate;
  tableId?: string;
  isMultipleSelected: boolean;
  canDuplicate: boolean;
  recordMenu: RecordMenuState;
}): IMenuItemProps<MenuItemType>[] => [
  {
    type: MenuItemType.Copy,
    name: t('table:menu.copy'),
    icon: <Copy className={iconClassName} />,
    hidden: !recordMenu?.copySelection,
    onClick: () => {
      void recordMenu?.copySelection?.();
    },
  },
  {
    type: MenuItemType.Duplicate,
    name: isMultipleSelected
      ? t('table:menu.duplicateRecords')
      : t('sdk:expandRecord.duplicateRecord'),
    icon: <CopyPlus className={iconClassName} />,
    hidden: !canDuplicate,
    onClick: () => {
      if (tableId && recordMenu?.duplicateRecord) {
        void recordMenu.duplicateRecord();
      }
    },
  },
  {
    type: MenuItemType.CopyLink,
    name: t('sdk:expandRecord.copyRecordUrl'),
    icon: <Link className={iconClassName} />,
    hidden: isMultipleSelected,
    onClick: () => {
      if (tableId && recordMenu?.copyRecordUrl) {
        void recordMenu.copyRecordUrl();
      }
    },
  },
];

const buildCollaborationMenuItems = ({
  t,
  tableId,
  isMultipleSelected,
  canUpdate,
  commentReadable,
  commentWritable,
  chatEnabled,
  recordMenu,
}: {
  t: MenuTranslate;
  tableId?: string;
  isMultipleSelected: boolean;
  canUpdate: boolean;
  commentReadable: boolean;
  commentWritable: boolean;
  chatEnabled: boolean;
  recordMenu: RecordMenuState;
}): IMenuItemProps<MenuItemType>[] => [
  {
    type: MenuItemType.ViewHistory,
    name: t('sdk:expandRecord.recordHistory.showRecordHistory'),
    icon: <History className={iconClassName} />,
    hidden: isMultipleSelected || !canUpdate,
    onClick: () => {
      if (tableId && recordMenu?.viewRecordHistory) {
        void recordMenu.viewRecordHistory();
      }
    },
  },
  {
    type: MenuItemType.AddComment,
    // read-only collaborators still get the thread, just not the composer
    name: commentWritable ? t('sdk:expandRecord.addRecordComment') : t('sdk:comment.title'),
    icon: <MessageSquare className={iconClassName} />,
    hidden: isMultipleSelected || !commentReadable,
    onClick: () => {
      if (tableId && recordMenu?.addRecordComment) {
        void recordMenu.addRecordComment();
      }
    },
  },
  {
    type: MenuItemType.AddToChat,
    name: t('table:menu.addToChat'),
    icon: <MessageSquareDot className={iconClassName} />,
    hidden: !chatEnabled || !recordMenu?.addToChat,
    onClick: () => {
      recordMenu?.addToChat?.();
    },
  },
];

const buildArchiveMenuItems = ({
  t,
  canArchive,
  isMultipleSelected,
  isUndeletable,
  tableId,
  recordMenu,
  needsUpgrade,
  upgradeBadge,
  onUpgradeClick,
}: {
  t: MenuTranslate;
  canArchive: boolean;
  isMultipleSelected: boolean;
  isUndeletable: boolean;
  tableId?: string;
  recordMenu: RecordMenuState;
  needsUpgrade: boolean;
  upgradeBadge: React.ReactNode;
  onUpgradeClick: () => void;
}): IMenuItemProps<MenuItemType>[] => {
  const name = isMultipleSelected
    ? t('table:menu.archiveAllSelectedRecords')
    : t('table:menu.archiveRecord');
  return [
    {
      type: MenuItemType.Archive,
      name,
      icon: <Archive className={iconClassName} />,
      hidden: !canArchive || isUndeletable || !recordMenu?.archiveRecords,
      render: needsUpgrade ? (
        <div className="flex items-center">
          <Archive className={iconClassName} />
          {name}
          <span className="pointer-events-none ms-2 flex items-center">{upgradeBadge}</span>
        </div>
      ) : undefined,
      onClick: () => {
        if (needsUpgrade) {
          onUpgradeClick();
          return;
        }
        if (recordMenu && tableId && recordMenu.archiveRecords) {
          void recordMenu.archiveRecords();
        }
      },
    },
  ];
};

const buildDeleteMenuItems = ({
  t,
  canDelete,
  isMultipleSelected,
  isUndeletable,
  tableId,
  recordMenu,
}: {
  t: MenuTranslate;
  canDelete: boolean;
  isMultipleSelected: boolean;
  isUndeletable: boolean;
  tableId?: string;
  recordMenu: RecordMenuState;
}): IMenuItemProps<MenuItemType>[] => [
  {
    type: MenuItemType.Delete,
    name: isMultipleSelected
      ? t('table:menu.deleteAllSelectedRecords')
      : t('table:menu.deleteRecord'),
    icon: <Trash className={iconClassName} />,
    hidden: !canDelete || isUndeletable,
    className: 'text-red-500 aria-selected:text-red-500',
    onClick: () => {
      if (recordMenu && tableId && recordMenu.deleteRecords) {
        void recordMenu.deleteRecords();
      }
    },
  },
];

const InsertRecordRender = (props: InsertRecordRender) => {
  const { onClick, icon, type } = props;
  const [num, setNumber] = useState(1);
  const i18nKey =
    type === MenuItemType.InsertAbove
      ? 'table:menu.insertRecordAbove'
      : 'table:menu.insertRecordBelow';
  return (
    <Button
      variant={'ghost'}
      size="sm"
      className="size-full h-8 justify-start gap-0 px-2"
      onClick={() => {
        onClick(num);
      }}
    >
      {icon}
      <div className="flex flex-1 items-center text-sm">
        <Trans
          ns={tableConfig.i18nNamespaces}
          i18nKey={i18nKey}
          components={{
            input: (
              <Input
                className="mx-1 h-6 w-14"
                defaultValue={1}
                onKeyDown={(e) => {
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                }}
                onChange={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  const originValue = Math.abs(Math.round(Number(e.target.value)));
                  const newValue = Number.isNaN(originValue) ? 1 : originValue;
                  if (originValue > 1000) {
                    e.target.value = '1000';
                    setNumber(1000);
                    return;
                  }
                  setNumber(newValue);
                }}
              />
            ),
          }}
        />
      </div>
    </Button>
  );
};

export const RecordMenu = () => {
  const { recordMenu, closeRecordMenu } = useGridViewStore();
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const tableId = useTableId();
  const baseId = useBaseId();
  const view = useView();
  const viewId = view?.id;
  const permission = useTablePermission();
  const { shareId: shareViewId } = useContext(ShareViewContext);
  const { commentReadable, commentWritable } = useCommentPermission();
  const recordMenuRef = useRef<HTMLDivElement>(null);
  const { enable: aiEnable } = useAI();
  const usage = useBaseUsage({ disabled: !baseId });
  const chatEnabled = Boolean(aiEnable && usage?.limit?.chatAIEnable);
  const {
    archiveUnlocked,
    badge: archiveUpgradeBadge,
    needsUpgrade: archiveNeedsUpgrade,
    handleUpgradeClick: onArchiveUpgradeClick,
  } = useArchiveUpsell(usage);

  useClickAway(recordMenuRef, () => {
    closeRecordMenu();
  });

  const insertRecordFn = useCallback(
    (num: number, position: 'before' | 'after') => {
      if (!recordMenu) {
        return null;
      }
      const { record, insertRecord } = recordMenu;
      if (!tableId || !viewId || !record) return;
      insertRecord?.(record.id, position, num);
    },
    [recordMenu, tableId, viewId]
  );

  if (recordMenu == null) return null;

  const { record, isMultipleSelected } = recordMenu;

  if (!record && !isMultipleSelected) return null;

  const visible = Boolean(recordMenu);
  const position = recordMenu?.position;
  const isAutoSort = Boolean(view?.sort && !view.sort?.manualSort);
  const canCreate = Boolean(permission['record|create']);
  const canRead = Boolean(permission['record|read']);
  const canUpdate = Boolean(permission['record|update']);
  const canDelete = Boolean(permission['record|delete']);
  const canArchive = Boolean(permission['record|archive'] && archiveUnlocked);
  const style = position
    ? {
        left: position.x,
        top: position.y,
      }
    : {};

  const menuItemGroups: IMenuItemProps<MenuItemType>[][] = [
    buildInsertMenuItems({
      isMultipleSelected: Boolean(isMultipleSelected),
      canCreate,
      isAutoSort,
      insertRecordFn,
      t: t as unknown as MenuTranslate,
    }),
    buildDuplicateMenuItems({
      t: t as unknown as MenuTranslate,
      tableId,
      isMultipleSelected: Boolean(isMultipleSelected),
      // The bulk duplicate endpoint reads and creates records outside the share-view API.
      canDuplicate: canCreate && canRead && !(isMultipleSelected && shareViewId),
      recordMenu,
    }),
    buildCollaborationMenuItems({
      t: t as unknown as MenuTranslate,
      tableId,
      isMultipleSelected: Boolean(isMultipleSelected),
      canUpdate,
      commentReadable,
      commentWritable,
      chatEnabled,
      recordMenu,
    }),
    buildArchiveMenuItems({
      t: t as unknown as MenuTranslate,
      canArchive,
      isMultipleSelected: Boolean(isMultipleSelected),
      isUndeletable: Boolean(record?.undeletable),
      tableId,
      recordMenu,
      needsUpgrade: archiveNeedsUpgrade,
      upgradeBadge: archiveUpgradeBadge,
      onUpgradeClick: onArchiveUpgradeClick,
    }),
    buildDeleteMenuItems({
      t: t as unknown as MenuTranslate,
      canDelete,
      isMultipleSelected: Boolean(isMultipleSelected),
      isUndeletable: Boolean(record?.undeletable),
      tableId,
      recordMenu,
    }),
  ].map(filterVisibleMenuItems);

  if (menuItemGroups.every((menuItemGroup) => menuItemGroup.length === 0)) {
    return null;
  }

  return (
    <Popover open={visible}>
      <PopoverTrigger asChild style={style} className="absolute">
        <div className="size-0 opacity-0" />
      </PopoverTrigger>
      <PopoverContent
        className="size-auto min-w-40 rounded-md p-0"
        align="start"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Command ref={recordMenuRef} className="rounded-md border-none shadow-none" style={style}>
          <CommandList className="max-h-96">
            {menuItemGroups.map((items, index) => {
              const nextItems = menuItemGroups[index + 1] ?? [];
              const hasNextItems = nextItems.length > 0;
              if (!items.length) return null;

              return (
                <Fragment key={index}>
                  <CommandGroup aria-valuetext="name" className="p-1">
                    {items.map(({ type, name, icon, className, disabled, onClick, render }) => {
                      return (
                        <CommandItem
                          className={cn('h-8 px-2', className, {
                            'px-0': [MenuItemType.InsertBelow, MenuItemType.InsertAbove].includes(
                              type
                            ),
                          })}
                          key={type}
                          value={name}
                          onSelect={async () => {
                            if (disabled) {
                              return;
                            }
                            onClick();
                            closeRecordMenu();
                          }}
                        >
                          {disabled ? (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger
                                  className={cn('flex items-center gap-2', {
                                    'opacity-50': disabled,
                                  })}
                                >
                                  <div className="pointer-events-none">
                                    {render ? (
                                      render
                                    ) : (
                                      <>
                                        {icon}
                                        {name}
                                      </>
                                    )}
                                  </div>
                                </TooltipTrigger>
                                <TooltipContent hideWhenDetached={true}>
                                  {t('table:view.insertToolTip')}
                                </TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          ) : (
                            <>
                              {render ? (
                                render
                              ) : (
                                <>
                                  {icon}
                                  {name}
                                </>
                              )}
                            </>
                          )}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                  {hasNextItems && <CommandSeparator />}
                </Fragment>
              );
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
};
