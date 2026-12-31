'use client';

import { MoreHorizontal } from '@teable/icons';
import type {
  IBaseNodeVo,
  IBaseNodeWorkflowResourceMeta,
  IBaseNodeRoutineResourceMeta,
  IBaseNodeAppResourceMeta,
  IBaseNodeTableResourceMeta,
} from '@teable/openapi';
import { BaseNodeResourceType } from '@teable/openapi';
import { LocalStorageKeys } from '@teable/sdk/config';
import {
  useBaseId,
  useBasePermission,
  useIsAnonymous,
  useIsReadOnlyPreview,
} from '@teable/sdk/hooks';
import {
  AssistiveTreeDescription,
  createOnDropHandler,
  dragAndDropFeature,
  hotkeysCoreFeature,
  keyboardDragAndDropFeature,
  selectionFeature,
  syncDataLoaderFeature,
  useTree,
} from '@teable/ui-lib/base/headless-tree';
import type { DragTarget, ItemInstance } from '@teable/ui-lib/base/headless-tree';
import AddBoldIcon from '@teable/ui-lib/icons/app/add-bold.svg';
import { Button, cn, Input, Skeleton, type ButtonProps } from '@teable/ui-lib/shadcn';
import { ScrollArea, ScrollBar } from '@teable/ui-lib/shadcn/ui/scroll-area';
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from '@teable/ui-lib/shadcn/ui/tooltip';
import { Tree, TreeDragLine, TreeItem, TreeItemLabel } from '@teable/ui-lib/shadcn/ui/tree';
import { ChevronDownIcon, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useClickAway, useLocalStorage } from 'react-use';
import { Emoji } from '@/features/app/components/emoji/Emoji';
import { EmojiPicker } from '@/features/app/components/emoji/EmojiPicker';
import { HighlightMatch } from '@/features/app/components/HighlightMatch';
import { collapseChatPanelIfExpanded } from '@/features/app/components/sidebar/useChatPanelStore';
import { useShareUrlPrefix } from '@/features/app/context/ShareContext';
import { useBaseResource } from '@/features/app/hooks/useBaseResource';
import { useMenuShown } from '@/features/app/hooks/useMenuShown';
import { BaseNodeAddResourceButton } from '@overridable/BaseNodeAddResourceButton';
import { usePinActions } from '../../space/usePinActions';
import { usePinMap } from '../../space/usePinMap';
import { useTableHref } from '../../table-list/useTableHref';
import { useGridSearchStore } from '../../view/grid/useGridSearchStore';
import {
  BaseNodeResourceIconMap,
  getNodeIcon,
  getNodeName,
  getNodeUrl,
  ROOT_ID,
  searchTreeItems,
  useBaseNodeCreatePermissions,
  useBaseNodeCrud,
  useLocatedTreeNodes,
} from '../base-node/hooks';
import type { TreeItemData } from '../base-node/hooks';
import { useBaseNodeContext } from '../base-node/hooks/useBaseNodeContext';
import { BaseNodeMore } from './BaseNodeMore';
import { BaseNodeShareIndicator, useSharedNodeIds } from './BaseNodeShareIndicator';
import { BaseNodeStarButton, getNodePinType } from './BaseNodeStarButton';

const INDENTATION_WIDTH = 24;
/**
 * Compact (the space sidebar's project tree): a row's highlight spans the sidebar's width, as the
 * project row above does, so the level's indent goes inside the label instead of before it. The
 * label's extra 1.75rem is the 1.25rem inset the tree used to sit at plus its own 0.5rem, keeping
 * names where they were; the drag line, placed from the tree's edge, moves back by the 1.25rem.
 */
const COMPACT_ITEM_CLS = 'ps-0';
// 2rem to the icon, the label's 1px border included: under the space sidebar's group titles.
const COMPACT_LABEL_CLS = 'ps-[calc(var(--tree-padding)+2rem-1px)] pe-2';
const COMPACT_DRAG_LINE_CLS = 'ms-5';
// Flush: no group title above, so the icon sits at the label's own 0.5rem, as a full tree's does.
const FLUSH_LABEL_CLS = 'ps-[calc(var(--tree-padding)+0.5rem-1px)] pe-2';
const compactInsetClasses = (flush?: boolean) =>
  flush
    ? { label: FLUSH_LABEL_CLS, dragLine: undefined }
    : { label: COMPACT_LABEL_CLS, dragLine: COMPACT_DRAG_LINE_CLS };

/**
 * A node's name. In the compact tree (the resource pane's narrow column) a name cut short shows
 * in full after a pause on it, as the space sidebar's chat rows do; elsewhere the row's title does.
 * The tree's one `TooltipProvider` serves every row.
 */
const NodeName = ({
  name,
  search,
  compact,
  onDoubleClick,
}: {
  name: string;
  search?: string;
  compact?: boolean;
  onDoubleClick?: () => void;
}) => {
  const [open, setOpen] = useState(false);
  const nameRef = useRef<HTMLSpanElement>(null);
  const label = (
    <span ref={nameRef} className="truncate text-start" onDoubleClick={onDoubleClick}>
      <HighlightMatch text={name} query={search} />
    </span>
  );
  if (!compact) return label;
  return (
    <Tooltip
      delayDuration={600}
      open={open}
      onOpenChange={(next) => {
        const element = nameRef.current;
        setOpen(next && !!element && element.scrollWidth > element.clientWidth);
      }}
    >
      <TooltipTrigger asChild>{label}</TooltipTrigger>
      <TooltipPortal>
        {/* Clear of the window's edge, which the pane's column runs up to. */}
        <TooltipContent
          side="top"
          align="start"
          collisionPadding={8}
          className="max-w-80 whitespace-normal break-words"
        >
          {name}
        </TooltipContent>
      </TooltipPortal>
    </Tooltip>
  );
};

/** A row's trailing buttons: muted until hovered. */
const ROW_ACTION_CLS = 'text-muted-foreground hover:text-foreground';
// A row stays active while one of its menus is shown, fade-out included: the fading menu follows
// its button, which would move as the row's buttons collapse.
const GROUP_ACTIVE_WIDTH_CLS =
  'group-hover:w-auto group-has-[[data-state=open]]:w-auto group-has-[[data-menu-shown]]:w-auto group-data-[context-menu]:w-auto';
const GROUP_ACTIVE_OPACITY_CLS =
  'group-hover:opacity-100 group-has-[[data-state=open]]:opacity-100 group-has-[[data-menu-shown]]:opacity-100 group-data-[context-menu]:opacity-100';
const GROUP_ACTIVE_HIDDEN_CLS =
  'group-hover:hidden group-has-[[data-state=open]]:hidden group-has-[[data-menu-shown]]:hidden group-data-[context-menu]:hidden';

/** A row's trailing menu button, carrying `data-menu-shown` while its menu is on screen. */
const RowMenuButton = forwardRef<HTMLButtonElement, ButtonProps>(
  function RowMenuButton(props, ref) {
    const menuShown = useMenuShown(props);
    return <Button ref={ref} data-menu-shown={menuShown ? '' : undefined} {...props} />;
  }
);
const SCROLL_EDGE_THRESHOLD = 60; // pixels from edge to trigger scroll
const SCROLL_MAX_SPEED = 15; // max pixels per frame

// Custom hook for auto-scroll during drag
const useDragAutoScroll = (viewportRef: React.RefObject<HTMLDivElement | null>) => {
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    let scrollSpeed = 0;

    const scroll = () => {
      if (scrollSpeed !== 0) {
        viewport.scrollTop += scrollSpeed;
        rafRef.current = requestAnimationFrame(scroll);
      } else {
        rafRef.current = null;
      }
    };

    const handleDragOver = (e: DragEvent) => {
      const rect = viewport.getBoundingClientRect();
      const y = e.clientY;
      const distanceFromTop = y - rect.top;
      const distanceFromBottom = rect.bottom - y;

      if (distanceFromTop < SCROLL_EDGE_THRESHOLD) {
        // Accelerate based on proximity to edge
        const ratio = 1 - distanceFromTop / SCROLL_EDGE_THRESHOLD;
        scrollSpeed = -Math.round(SCROLL_MAX_SPEED * ratio);
        if (!rafRef.current) rafRef.current = requestAnimationFrame(scroll);
      } else if (distanceFromBottom < SCROLL_EDGE_THRESHOLD) {
        const ratio = 1 - distanceFromBottom / SCROLL_EDGE_THRESHOLD;
        scrollSpeed = Math.round(SCROLL_MAX_SPEED * ratio);
        if (!rafRef.current) rafRef.current = requestAnimationFrame(scroll);
      } else {
        scrollSpeed = 0;
      }
    };

    const stopScroll = () => {
      scrollSpeed = 0;
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    viewport.addEventListener('dragover', handleDragOver);
    viewport.addEventListener('dragend', stopScroll);
    viewport.addEventListener('drop', stopScroll);

    return () => {
      viewport.removeEventListener('dragover', handleDragOver);
      viewport.removeEventListener('dragend', stopScroll);
      viewport.removeEventListener('drop', stopScroll);
      stopScroll();
    };
  }, [viewportRef]);
};

type TreeMode = 'view' | 'edit';

interface IBaseNodeTreeProps {
  mode?: TreeMode;
  emptyText?: string;
  /** What an empty tree shows instead of `emptyText`, for a host with its own empty state. */
  empty?: React.ReactNode;
  skeleton?: React.ReactNode;
  onPrimaryAction?: (item: ItemInstance<TreeItemData>) => void;
  /** The resource pane's compact indentation and actions; the host draws the create button. */
  compact?: boolean;
  /** Compact rows start at the tree's edge instead of under a group title the host draws. */
  flush?: boolean;
  /** Filter this instance by name without changing the shared tree or saved folder expansion. */
  searchQuery?: string;
}

export const BaseNodeTree = (props: IBaseNodeTreeProps) => {
  const { mode = 'edit', emptyText, empty, onPrimaryAction, compact, flush, searchQuery } = props;
  const compactInset = compactInsetClasses(flush);
  const search = searchQuery?.trim().toLocaleLowerCase();
  const isEditMode = mode === 'edit';
  const { t } = useTranslation(['common', 'table']);
  const baseId = useBaseId() as string;
  const router = useRouter();
  const baseResource = useBaseResource();
  const { highlightedTableId } = useGridSearchStore();
  const { hrefMap: tableHrefMap, viewIdMap: tableViewIdsMap } = useTableHref();
  const permission = useBasePermission();
  const pinMap = usePinMap();
  const { togglePin } = usePinActions();
  const isAnonymous = useIsAnonymous();
  const isReadOnlyPreview = useIsReadOnlyPreview();
  /** The resource pane stars from a node's menu; elsewhere the row's star does it. */
  const starAction = (resourceType: BaseNodeResourceType, resourceId: string) => {
    const pinType = getNodePinType(resourceType);
    if (!compact || !pinType || isAnonymous || isReadOnlyPreview) return undefined;
    return {
      starred: Boolean(pinMap?.[resourceId]),
      onToggle: () => togglePin(resourceId, pinType),
    };
  };
  const shareUrlPrefix = useShareUrlPrefix();
  const {
    canCreateTable,
    canCreateDashboard,
    canCreateWorkflow,
    canCreateRoutine,
    canCreateApp,
    canCreateFolder,
  } = useBaseNodeCreatePermissions();
  const canUpdateTable = Boolean(permission?.['table|update']);

  const canCreateResource =
    isEditMode &&
    Boolean(
      canCreateTable ||
      canCreateDashboard ||
      canCreateWorkflow ||
      canCreateRoutine ||
      canCreateApp ||
      canCreateFolder
    );
  const canMoveNode = isEditMode && Boolean(permission?.['base|update']);
  const { sharedNodeIds } = useSharedNodeIds();

  const { isLoading, maxFolderDepth, treeItems, setTreeItems } = useBaseNodeContext();
  const isLocated = useLocatedTreeNodes(treeItems);
  const displayedTreeItems = useMemo(
    () => (search ? searchTreeItems(treeItems, search) : treeItems),
    [treeItems, search]
  );
  const displayedTreeItemsRef = useRef(displayedTreeItems);
  const searchExpandedItems = useMemo(
    () =>
      Object.values(displayedTreeItems)
        .filter((node) => node.resourceType === BaseNodeResourceType.Folder)
        .map((node) => node.id),
    [displayedTreeItems]
  );
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    nodeId: string;
    resourceType: BaseNodeResourceType;
    resourceId: string;
  } | null>(null);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const draggedItemsRef = useRef<ItemInstance<TreeItemData>[]>([]);
  const treeItemsRef = useRef(treeItems);
  const viewportRef = useRef<HTMLDivElement>(null);
  const focusedNodeIdRef = useRef<string | null>(null);
  const [selectedItems, setSelectedItems] = useState<string[]>([]);
  const [expandedItemsMap, setExpandedItemsMap] = useLocalStorage<Record<string, string[]>>(
    LocalStorageKeys.BaseNodeTreeExpandedItems,
    {}
  );
  const [expandedItems, setExpandedItems] = useState<string[]>(expandedItemsMap?.[baseId] ?? []);
  useEffect(() => {
    setExpandedItemsMap((prev) => {
      return {
        ...prev,
        [baseId]: expandedItems,
      };
    });
  }, [expandedItems, baseId, setExpandedItemsMap]);

  const getItemUrl = useCallback(
    (item: ItemInstance<TreeItemData>): string | null => {
      const node = item.getItemData();
      const { resourceType, resourceId } = node;

      if (resourceType === BaseNodeResourceType.Table) {
        const url = tableHrefMap[resourceId];
        if (url) return url;
      }

      const urlObj = getNodeUrl({
        baseId,
        resourceType,
        resourceId,
        urlPrefix: shareUrlPrefix,
      });
      return urlObj?.pathname ?? null;
    },
    [baseId, tableHrefMap, shareUrlPrefix]
  );

  const handleModifierClick = useCallback(
    (e: React.MouseEvent, item: ItemInstance<TreeItemData>) => {
      // Check for Cmd (Mac) or Ctrl (Windows/Linux)
      if (e.metaKey || e.ctrlKey) {
        const url = getItemUrl(item);
        if (url) {
          e.preventDefault();
          e.stopPropagation();
          window.open(url, '_blank');
        }
      }
    },
    [getItemUrl]
  );

  const handlePrimaryAction = useCallback(
    (item: ItemInstance<TreeItemData>) => {
      if (onPrimaryAction) {
        onPrimaryAction(item);
        return;
      }
      const node = item.getItemData();
      const { resourceType, resourceId } = node;
      // Share pages need full navigation (no shallow) so getServerSideProps runs
      const isSharePage = Boolean(shareUrlPrefix);
      if (resourceType === BaseNodeResourceType.Table) {
        const viewId = tableViewIdsMap[resourceId];
        const url = tableHrefMap[resourceId];
        if (url) {
          collapseChatPanelIfExpanded();
          router.push({ pathname: url }, undefined, {
            shallow: !isSharePage && Boolean(viewId),
          });
          return;
        }
      }

      const url = getNodeUrl({
        baseId,
        resourceType,
        resourceId,
        urlPrefix: shareUrlPrefix,
      });
      if (!url) return;
      // A folder never reaches here (getNodeUrl returns null for it), so this
      // only fires for node clicks that actually navigate to content
      collapseChatPanelIfExpanded();
      // Table URLs built here have no view id (hrefMap not ready yet); only a
      // non-shallow navigation runs getServerSideProps, which redirects to the
      // last-visited/default view. A shallow push would strand the page on a
      // viewless URL.
      router.push(url, undefined, {
        shallow: !isSharePage && resourceType !== BaseNodeResourceType.Table,
      });
    },
    [baseId, router, tableHrefMap, tableViewIdsMap, onPrimaryAction, shareUrlPrefix]
  );

  const handleDrop = (items: ItemInstance<TreeItemData>[], target: DragTarget<TreeItemData>) => {
    if (!canMoveNode) return Promise.resolve();
    draggedItemsRef.current = items;
    // Effects that run between the drop's remove and insert steps can clear draggedItemsRef
    const draggedNodeId = items[0].getId();
    const handler = createOnDropHandler<TreeItemData>((parentItem, newChildrenIds) => {
      setTreeItems((prevItems) => ({
        ...prevItems,
        [parentItem.getId()]: {
          ...prevItems[parentItem.getId()],
          children: newChildrenIds,
        },
      }));

      const newIndex = newChildrenIds.indexOf(draggedNodeId);
      if (newIndex === -1) return;

      const parentId = parentItem.getId() === ROOT_ID ? null : parentItem.getId();
      let anchorId: string | undefined;
      let position: 'before' | 'after' | undefined;

      if (newIndex > 0 && newChildrenIds[newIndex - 1]) {
        anchorId = newChildrenIds[newIndex - 1];
        position = 'after';
      } else if (newChildrenIds[newIndex + 1]) {
        anchorId = newChildrenIds[newIndex + 1];
        position = 'before';
      }
      curdHooks.moveNode(draggedNodeId, {
        parentId: anchorId ? undefined : parentId,
        anchorId,
        position,
      });
    });
    return handler(items, target);
  };

  const tree = useTree<TreeItemData>({
    state: {
      selectedItems: search ? selectedItems.filter((id) => displayedTreeItems[id]) : selectedItems,
      expandedItems: search ? searchExpandedItems : expandedItems,
    },
    setSelectedItems,
    setExpandedItems: search ? () => undefined : setExpandedItems,
    rootItemId: ROOT_ID,
    indent: INDENTATION_WIDTH,
    dataLoader: {
      getItem: (itemId) => displayedTreeItemsRef.current[itemId] ?? {},
      getChildren: (itemId) => displayedTreeItemsRef.current[itemId]?.children ?? [],
    },
    getItemName: (item) => getNodeName(item.getItemData()),
    isItemFolder: (item) => item.getItemData().resourceType === BaseNodeResourceType.Folder,
    canReorder: true,
    canDrag: () => !search && !editingNodeId,
    canDrop: (items, target) => {
      // Basic validation
      if (search || editingNodeId || !canMoveNode || items.length !== 1) return false;

      const isDraggingFolder = items[0].isFolder();
      const isReordering = 'childIndex' in target;

      // === Non-folder items ===
      if (!isDraggingFolder) {
        // Reorder: ✅ allowed at any level
        if (isReordering) return true;
        // Drop into folder: ✅ | Drop into non-folder: ❌
        return target.item.isFolder();
      }

      // === Folder items ===
      const subtreeDepth = getMaxFolderSubtreeDepth(items[0].getId(), treeItemsRef.current);

      if (isReordering) {
        return target.dragLineLevel + subtreeDepth < maxFolderDepth;
      }

      return (
        target.item.isFolder() && getItemLevel(target.item) + subtreeDepth < maxFolderDepth - 1
      );
    },
    onDrop: handleDrop,
    onPrimaryAction: handlePrimaryAction,
    features: [
      syncDataLoaderFeature,
      selectionFeature,
      hotkeysCoreFeature,
      dragAndDropFeature,
      keyboardDragAndDropFeature,
    ],
  });

  const createSuccefulyCallback = useCallback(
    (node: IBaseNodeVo) => {
      const { resourceType, resourceId, parentId, resourceMeta } = node;
      const viewId =
        resourceType === BaseNodeResourceType.Table ? resourceMeta?.defaultViewId : undefined;
      const parentItem = parentId ? treeItemsRef.current[parentId] : null;

      const url = getNodeUrl({
        baseId,
        resourceType,
        resourceId,
        viewId,
        urlPrefix: shareUrlPrefix,
      });
      if (url) {
        if (resourceType === BaseNodeResourceType.Table) {
          router.push(url, undefined, { shallow: Boolean(viewId) });
        } else {
          router.push(url, undefined, { shallow: true });
        }
      }

      if (parentItem && parentItem.resourceType === BaseNodeResourceType.Folder) {
        setExpandedItems((prev) => [...(prev ?? []), parentItem.id]);
      }
      setSelectedItems([node.id]);
    },
    [baseId, router, setExpandedItems, setSelectedItems, shareUrlPrefix]
  );

  const getAllParentIds = useCallback((nodeId: string) => {
    const parentIds: string[] = [];
    let parentId = treeItemsRef.current[nodeId]?.parentId;
    while (parentId) {
      parentIds.push(parentId);
      parentId = treeItemsRef.current[parentId]?.parentId;
    }
    return parentIds;
  }, []);

  const curdHooks = useBaseNodeCrud({
    onCreateSuccess: createSuccefulyCallback,
  });

  useEffect(() => {
    treeItemsRef.current = treeItems;
  }, [treeItems]);

  useEffect(() => {
    displayedTreeItemsRef.current = displayedTreeItems;
  }, [displayedTreeItems]);

  const currentResourceId = useMemo(() => {
    switch (baseResource.resourceType) {
      case BaseNodeResourceType.Table:
        return baseResource.tableId;
      case BaseNodeResourceType.Dashboard:
        return baseResource.dashboardId;
      case BaseNodeResourceType.Workflow:
        return baseResource.workflowId;
      case BaseNodeResourceType.Routine:
        return baseResource.routineId;
      case BaseNodeResourceType.App:
        return baseResource.appId;
      default:
        return undefined;
    }
  }, [baseResource]);

  const currentRouteNodeId = useMemo(() => {
    const nodes = Object.values(treeItems);
    const { resourceType } = baseResource;
    return (
      nodes.find(
        (node) => node.resourceType === resourceType && node.resourceId === currentResourceId
      )?.id ?? null
    );
  }, [treeItems, baseResource, currentResourceId]);

  useEffect(() => {
    if (search) return;
    if (Object.keys(treeItems).length === 0) return;
    if (!currentRouteNodeId) {
      setSelectedItems([]);
      return;
    }

    const parentIds = getAllParentIds(currentRouteNodeId);
    if (parentIds.length > 0) {
      setExpandedItems((prev) => [...new Set([...(prev ?? []), ...parentIds])]);
    }
    setSelectedItems([currentRouteNodeId]);
  }, [treeItems, currentRouteNodeId, getAllParentIds, setExpandedItems, setSelectedItems, search]);

  useEffect(() => {
    if (search) return;
    if (Object.keys(treeItems).length === 0) return;
    if (selectedItems.length === 0) {
      focusedNodeIdRef.current = null;
      return;
    }
    const currentId = selectedItems[0];
    if (focusedNodeIdRef.current === currentId) return;
    const focusItem = tree.getItemInstance(currentId);
    if (!focusItem) return;

    focusItem.setFocused();
    focusedNodeIdRef.current = currentId;

    const draggedNodeId = draggedItemsRef.current[0]?.getId();
    if (!draggedNodeId) {
      focusItem.scrollTo({ block: 'nearest', inline: 'nearest' });
      return;
    }

    const isCurrentRouteNode = currentId === currentRouteNodeId;
    if (draggedNodeId !== currentId || isCurrentRouteNode) {
      draggedItemsRef.current = [];
    }
  }, [currentRouteNodeId, selectedItems, tree, treeItems, search]);

  useEffect(() => {
    if (search) return;
    if (!highlightedTableId || Object.keys(treeItems).length === 0) return;
    const node = Object.values(treeItems).find(
      (n) => n.resourceType === BaseNodeResourceType.Table && n.resourceId === highlightedTableId
    );
    if (!node) return;
    const parentIds = getAllParentIds(node.id);
    if (parentIds.length > 0) {
      setExpandedItems((prev) => [...new Set([...(prev ?? []), ...parentIds])]);
    }
    const raf = requestAnimationFrame(() => {
      const item = tree.getItemInstance(node.id);
      item?.scrollTo({ block: 'nearest', inline: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [highlightedTableId, treeItems, tree, getAllParentIds, setExpandedItems, search]);

  useEffect(() => {
    if (isLoading) return;
    tree.rebuildTree();
  }, [tree, displayedTreeItems, isLoading]);

  useEffect(() => {
    let timeout: NodeJS.Timeout | null = null;
    if (editingNodeId) {
      timeout = setTimeout(() => {
        if (inputRef.current) {
          inputRef.current.focus();
          inputRef.current.select();
        }
      }, 200);
    }
    return () => {
      if (timeout) {
        clearTimeout(timeout);
      }
    };
  }, [editingNodeId]);

  useClickAway(inputRef, () => {
    const update = (editingNodeId: string) => {
      const item = tree.getItemInstance(editingNodeId);
      if (!item) return;
      const oldVal = item?.getItemName() ?? '';
      const newVal = inputRef.current?.value ?? '';
      if (oldVal === newVal) return;
      const nodeId = item.getId();
      // The global mutation error handler shows the failure; keep it from going unhandled.
      curdHooks.updateNode(nodeId, { name: newVal }).catch(() => undefined);
    };
    if (editingNodeId) {
      update(editingNodeId);
      setEditingNodeId(null);
    }
  });

  useDragAutoScroll(viewportRef);

  if (!baseId) {
    return null;
  }

  const ItemIcon = ({ item }: { item: ItemInstance<TreeItemData> }) => {
    const nodeId = item.getId();
    const data = item.getItemData();
    if (!data) return null;
    const IconComponent = BaseNodeResourceIconMap[data.resourceType];
    const { resourceType } = data;
    const icon = getNodeIcon(data);
    const isFolder = item.isFolder();
    if (isFolder) {
      return (
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground group-aria-[expanded=false]:-rotate-90" />
      );
    }
    return (
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
      <div
        className="flex size-4 shrink-0 cursor-pointer items-center justify-center"
        onClick={(e) => e.stopPropagation()}
      >
        {resourceType === BaseNodeResourceType.Table && (
          <EmojiPicker
            className="flex size-full items-center justify-center hover:bg-muted-foreground/60"
            icon={icon}
            onChange={(icon: string) =>
              curdHooks.updateNode(nodeId, { icon }).catch(() => undefined)
            }
            onRemove={() => curdHooks.updateNode(nodeId, { icon: null }).catch(() => undefined)}
            disabled={!canUpdateTable}
          >
            {icon ? <Emoji emoji={icon} size="1rem" /> : <IconComponent className="size-full" />}
          </EmojiPicker>
        )}
        {resourceType !== BaseNodeResourceType.Table && <IconComponent className="size-full" />}
      </div>
    );
  };

  const ItemStatus = ({ item }: { item: ItemInstance<TreeItemData> }) => {
    const node = item.getItemData();
    if (!node) return null;
    const { resourceType, resourceMeta } = node;
    const isWorkflowActive =
      resourceType === BaseNodeResourceType.Workflow &&
      (resourceMeta as IBaseNodeWorkflowResourceMeta)?.isActive;
    const isRoutineActive =
      resourceType === BaseNodeResourceType.Routine &&
      (resourceMeta as IBaseNodeRoutineResourceMeta)?.status === 'active';
    const isAppPublished =
      resourceType === BaseNodeResourceType.App &&
      (resourceMeta as IBaseNodeAppResourceMeta)?.publicUrl;
    if (isWorkflowActive || isRoutineActive || isAppPublished) {
      return <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />;
    }
    return null;
  };

  const renderEmpty = () => {
    if (isLoading) {
      return (
        <>
          {props.skeleton ? (
            props.skeleton
          ) : (
            <div className="flex w-full flex-col gap-2 !border-none px-2">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
            </div>
          )}
        </>
      );
    } else if (empty) {
      return empty;
    } else if (emptyText) {
      return (
        <div className="flex min-h-16 w-full flex-col items-center justify-center gap-2 px-2 ">
          <p className="text-sm text-muted-foreground">{emptyText}</p>
        </div>
      );
    }
  };

  const renderViewTree = () => {
    return (
      <ScrollArea
        viewportRef={viewportRef}
        className={cn(
          'flex w-full !border-none px-2 [&>[data-radix-scroll-area-viewport]>div]:!block [&>[data-radix-scroll-area-viewport]>div]:!min-w-0',
          compact && 'px-0'
        )}
        scrollBar="none"
      >
        <Tree indent={INDENTATION_WIDTH} tree={tree} className="py-1">
          <AssistiveTreeDescription tree={tree} />
          {tree.getItems().map((item) => {
            const nodeId = item.getId();
            const node = item.getItemData();
            if (!node || Object.keys(node).length === 0) return null;
            const { resourceType, resourceId } = node;
            const name = getNodeName(node);
            const isPinned = pinMap?.[resourceId];
            return (
              <TreeItem
                asChild
                key={nodeId}
                item={item}
                className={cn(compact && COMPACT_ITEM_CLS)}
              >
                <div
                  className="h-8 w-full cursor-pointer"
                  onClickCapture={(e) => handleModifierClick(e, item)}
                >
                  <TreeItemLabel
                    className={cn(
                      'size-full min-w-0 py-0',
                      compact && ['text-sm', compactInset.label]
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <ItemIcon item={item} />
                      <div
                        className="flex min-w-0 grow items-center"
                        title={compact ? undefined : name}
                      >
                        <NodeName name={name} search={search} compact={compact} />
                        <div
                          className={cn(
                            'flex shrink-0 items-center gap-1',
                            compact ? 'ps-2' : 'ms-auto ps-1'
                          )}
                        >
                          <ItemStatus item={item} />
                          {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events */}
                          <div
                            onClick={(e) => {
                              e.stopPropagation();
                            }}
                            className={cn('flex shrink-0 cursor-pointer items-center', {
                              'w-0 group-hover:w-auto': !isPinned,
                            })}
                          >
                            <BaseNodeStarButton
                              resourceType={resourceType}
                              resourceId={resourceId}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  </TreeItemLabel>
                </div>
              </TreeItem>
            );
          })}
          <TreeDragLine className={cn(compact && compactInset.dragLine)} />
        </Tree>
        <ScrollBar className="z-30" />
      </ScrollArea>
    );
  };

  const renderEditTree = () => {
    return (
      <ScrollArea
        viewportRef={viewportRef}
        className={cn(
          'flex w-full px-2 [&>[data-radix-scroll-area-viewport]>div]:!block [&>[data-radix-scroll-area-viewport]>div]:!min-w-0',
          {
            '!border-none': canCreateResource,
            'px-0': compact,
          }
        )}
        scrollBar="none"
      >
        <Tree indent={INDENTATION_WIDTH} tree={tree} className="py-1">
          <AssistiveTreeDescription tree={tree} />
          {/* eslint-disable-next-line sonarjs/cognitive-complexity */}{' '}
          {tree.getItems().map((item) => {
            const nodeId = item.getId();
            const node = item.getItemData();
            if (!node || Object.keys(node).length === 0) return null;
            const { resourceType, resourceId } = node;
            const name = getNodeName(node);
            const isHighlighted = highlightedTableId === resourceId;
            const located = isLocated(nodeId, item.isExpanded());
            const isPinned = pinMap?.[resourceId];
            const showShareIndicator = !shareUrlPrefix;
            const isContextMenuTarget = contextMenuOpen && contextMenu?.nodeId === nodeId;
            const tableMeta = node.resourceMeta as IBaseNodeTableResourceMeta | undefined;
            const hasLoginApps =
              resourceType === BaseNodeResourceType.Table &&
              Boolean(tableMeta?.loginApps?.length || tableMeta?.loginAppId);
            return (
              <TreeItem
                asChild
                key={nodeId}
                item={item}
                className={cn(compact && COMPACT_ITEM_CLS)}
              >
                <div
                  className="h-8 w-full cursor-pointer"
                  data-table-id={
                    resourceType === BaseNodeResourceType.Table ? resourceId : undefined
                  }
                  data-context-menu={isContextMenuTarget ? '' : undefined}
                  onClickCapture={(e) => handleModifierClick(e, item)}
                  onContextMenu={(e) => {
                    // React events from portaled dialogs still bubble through the node component tree.
                    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
                    e.preventDefault();
                    setContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      nodeId,
                      resourceType,
                      resourceId,
                    });
                    setContextMenuOpen(true);
                  }}
                >
                  <TreeItemLabel
                    className={cn(
                      'size-full min-w-0 py-0',
                      compact && ['text-sm', compactInset.label],
                      {
                        'bg-orange-300/40 hover:bg-orange-300/40': isHighlighted,
                        'bg-orange-300/40 ring-1 ring-inset ring-orange-500 hover:bg-orange-300/40':
                          located,
                        'group-has-[[data-state=open]]:bg-accent group-has-[[data-menu-shown]]:bg-accent':
                          !isHighlighted,
                        'bg-accent': isContextMenuTarget && !isHighlighted,
                      }
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {editingNodeId === nodeId ? (
                        <Input
                          ref={inputRef}
                          type="text"
                          defaultValue={item.getItemName()}
                          className="h-7 w-full cursor-text select-text"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              const newVal = e.currentTarget.value;
                              if (newVal && newVal !== item.getItemName()) {
                                curdHooks
                                  .updateNode(nodeId, { name: newVal })
                                  .catch(() => undefined);
                              }
                              setEditingNodeId(null);
                            } else if (e.key === 'Escape') {
                              setEditingNodeId(null);
                            }
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                          }}
                          onMouseDown={(e) => {
                            e.stopPropagation();
                          }}
                        />
                      ) : (
                        <>
                          <ItemIcon item={item} />
                          <div
                            className="flex min-w-0 grow items-center"
                            title={compact ? undefined : name}
                          >
                            <NodeName
                              name={name}
                              search={search}
                              compact={compact}
                              onDoubleClick={() => setEditingNodeId(nodeId)}
                            />
                            <div
                              className={cn(
                                'flex shrink-0 items-center gap-1',
                                compact ? 'ps-2' : 'ms-auto ps-1'
                              )}
                            >
                              <ItemStatus item={item} />
                            </div>
                          </div>
                          {
                            // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
                            <div
                              onClick={(e) => {
                                e.stopPropagation();
                              }}
                              className="flex shrink-0 items-center"
                            >
                              {/* The resource pane stars from the node's menu instead. */}
                              {!compact && (
                                <BaseNodeStarButton
                                  resourceType={resourceType}
                                  resourceId={resourceId}
                                  // 16px, with the ghost buttons' hover beside it; muted until
                                  // hovered, or yellow and deepening when hovered once pinned.
                                  className={cn(
                                    'h-4 rounded-md hover:bg-accent',
                                    isPinned
                                      ? 'w-auto hover:fill-yellow-500 hover:text-yellow-500'
                                      : 'w-0',
                                    !isPinned && [GROUP_ACTIVE_WIDTH_CLS, 'hover:text-foreground'],
                                    GROUP_ACTIVE_OPACITY_CLS
                                  )}
                                />
                              )}
                              <div
                                className={cn(
                                  'flex shrink-0 items-center overflow-hidden gap-1',
                                  GROUP_ACTIVE_WIDTH_CLS,
                                  isContextMenuTarget ? 'w-auto' : 'w-0'
                                )}
                              >
                                {canCreateResource && (
                                  <BaseNodeAddResourceButton
                                    createNode={curdHooks.createNode}
                                    parentId={nodeId === ROOT_ID ? undefined : nodeId}
                                    canCreateFolder={
                                      canCreateFolder && checkCanCreateFolder(item, maxFolderDepth)
                                    }
                                    canCreateTable={canCreateTable}
                                    canCreateDashboard={canCreateDashboard}
                                    canCreateWorkflow={canCreateWorkflow}
                                    canCreateRoutine={canCreateRoutine}
                                    canCreateApp={canCreateApp}
                                  >
                                    <RowMenuButton
                                      variant="ghost"
                                      size="icon-xs"
                                      className={cn(
                                        'size-4 shrink-0 p-0 group-data-[folder=false]:hidden',
                                        ROW_ACTION_CLS
                                      )}
                                    >
                                      <AddBoldIcon className="size-full" />
                                    </RowMenuButton>
                                  </BaseNodeAddResourceButton>
                                )}
                                <BaseNodeMore
                                  resourceType={resourceType}
                                  resourceId={resourceId}
                                  star={starAction(resourceType, resourceId)}
                                  onRename={() => setEditingNodeId(nodeId)}
                                  onCreateSuccess={createSuccefulyCallback}
                                >
                                  <RowMenuButton
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label={`${t('common:actions.more')}: ${name}`}
                                    className={cn('size-4 shrink-0 p-0', ROW_ACTION_CLS)}
                                  >
                                    <MoreHorizontal className="size-full" />
                                  </RowMenuButton>
                                </BaseNodeMore>
                              </div>
                              {!isContextMenuTarget && (
                                <>
                                  {hasLoginApps && (
                                    <span
                                      className={cn(
                                        'flex size-4 shrink-0 items-center justify-center text-muted-foreground',
                                        GROUP_ACTIVE_HIDDEN_CLS
                                      )}
                                    >
                                      <ShieldCheck className="size-4" />
                                    </span>
                                  )}
                                  {showShareIndicator && (
                                    <BaseNodeShareIndicator
                                      nodeId={nodeId}
                                      sharedNodeIds={sharedNodeIds}
                                      node={node}
                                      className={cn('ms-1', GROUP_ACTIVE_HIDDEN_CLS)}
                                    />
                                  )}
                                </>
                              )}
                            </div>
                          }
                        </>
                      )}
                    </div>
                  </TreeItemLabel>
                </div>
              </TreeItem>
            );
          })}
          <TreeDragLine className={cn(compact && compactInset.dragLine)} />
        </Tree>
        {contextMenu &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              style={{
                position: 'fixed',
                left: contextMenu.x,
                top: contextMenu.y,
                width: 0,
                height: 0,
                zIndex: 50,
              }}
            >
              <BaseNodeMore
                key={`${contextMenu.nodeId}-${contextMenu.x}-${contextMenu.y}`}
                resourceType={contextMenu.resourceType}
                resourceId={contextMenu.resourceId}
                star={starAction(contextMenu.resourceType, contextMenu.resourceId)}
                open={contextMenuOpen}
                setOpen={setContextMenuOpen}
                contentAlign="start"
                onRename={() => {
                  setEditingNodeId(contextMenu.nodeId);
                  setContextMenu(null);
                  setContextMenuOpen(false);
                }}
                onCreateSuccess={createSuccefulyCallback}
              >
                <span className="absolute size-0 overflow-hidden" />
              </BaseNodeMore>
            </div>,
            document.body
          )}
        <ScrollBar className="z-30" />
      </ScrollArea>
    );
  };

  return (
    <>
      {canCreateResource && !compact && (
        <div className="flex w-full flex-col px-4 pb-2 pt-4">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="w-full">
                  <BaseNodeAddResourceButton
                    createNode={curdHooks.createNode}
                    parentId={ROOT_ID}
                    canCreateFolder={canCreateFolder}
                    canCreateTable={canCreateTable}
                    canCreateDashboard={canCreateDashboard}
                    canCreateWorkflow={canCreateWorkflow}
                    canCreateRoutine={canCreateRoutine}
                    canCreateApp={canCreateApp}
                  >
                    <Button
                      variant={'outline'}
                      size={'xs'}
                      className="w-full"
                      disabled={!canCreateResource}
                    >
                      <AddBoldIcon className="size-4" />
                      <span className="truncate text-start">{t('common:base.createResource')}</span>
                    </Button>
                  </BaseNodeAddResourceButton>
                </span>
              </TooltipTrigger>
              {!canCreateResource && (
                <TooltipContent>{t('common:base.noPermissionToCreateResource')}</TooltipContent>
              )}
            </Tooltip>
          </TooltipProvider>
        </div>
      )}
      <TooltipProvider>
        {Object.keys(treeItems).length === 0
          ? renderEmpty()
          : isEditMode
            ? renderEditTree()
            : renderViewTree()}
      </TooltipProvider>
    </>
  );
};

const getItemLevel = (item: ItemInstance<TreeItemData>) => {
  const meta = item.getItemMeta();
  return meta.level;
};

const getMaxFolderSubtreeDepth = (
  itemId: string,
  treeItems: Record<string, TreeItemData>
): number => {
  const item = treeItems[itemId];
  if (!item?.children?.length) return 0;
  const folderChildren = item.children.filter(
    (childId) => treeItems[childId]?.resourceType === BaseNodeResourceType.Folder
  );
  if (folderChildren.length === 0) return 0;
  return 1 + Math.max(...folderChildren.map((id) => getMaxFolderSubtreeDepth(id, treeItems)));
};

const checkCanCreateFolder = (item: ItemInstance<TreeItemData>, maxFolderDepth: number) => {
  const level = getItemLevel(item);
  return level < maxFolderDepth - 1;
};
