/* eslint-disable sonarjs/no-identical-functions */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { IHttpError } from '@teable/core';
import { getUniqName, hasPermission } from '@teable/core';
import { FileCsv, FileExcel, History, Code2, Download, Share2 } from '@teable/icons';
import type {
  IBaseNodeAppResourceMeta,
  IBaseNodeVo,
  IBaseNodeTableResourceMeta,
  IDeleteBaseNodeProgress,
  IDuplicateBaseNodeRo,
  IDuplicateTableCheckVo,
} from '@teable/openapi';
import { BaseNodeResourceType, SUPPORTEDTYPE, getTableSearchAdmission } from '@teable/openapi';
import {
  getUsageLimitTriggerFromError,
  UsageLimitModalType,
  UsageLimitTrigger,
  useUsageLimitModalStore,
} from '@teable/sdk/components/billing/store';
import { raiseRecordPanel } from '@teable/sdk/components/expand-record/raiseRecordPanel';
import { RecordHistory } from '@teable/sdk/components/expand-record/RecordHistory';
import { ReactQueryKeys } from '@teable/sdk/config';
import {
  useBase,
  useBaseId,
  useBasePermission,
  useIsAnonymous,
  useIsReadOnlyPreview,
  useTables,
} from '@teable/sdk/hooks';
import { ConfirmDialog } from '@teable/ui-lib/base';
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  Label,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTrigger,
  Switch,
} from '@teable/ui-lib/shadcn';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import {
  AppWindowMacIcon,
  Archive,
  CopyPlus,
  FileInputIcon,
  FolderInput,
  AlignLeft,
  Info,
  LayoutTemplate,
  Pen,
  Search,
  Star,
  StarOff,
  ShieldCheck,
  Trash,
} from 'lucide-react';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import type { ComponentType, ReactNode } from 'react';
import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { FolderDeleteConfirmDialog } from '@/features/app/components/folder-delete-confirm-dialog';
import { OperationPreviewPanel } from '@/features/app/components/operation-preview';
import type { OperationPreviewPanelProps } from '@/features/app/components/operation-preview/OperationPreviewPanel';
import {
  TemplateHostContext,
  useTemplateProjectInfo,
} from '@/features/app/components/space/template/host-context';
import { TableDeleteConfirmDialog } from '@/features/app/components/table-delete-confirm-dialog/TableDeleteConfirmDialog';
import { useShareUrlPrefix } from '@/features/app/context/ShareContext';
import { useArchiveUpsell } from '@/features/app/hooks/useArchiveUpsell';
import { useBaseResource } from '@/features/app/hooks/useBaseResource';
import { useBaseUsage } from '@/features/app/hooks/useBaseUsage';
import { useEnv } from '@/features/app/hooks/useEnv';
import { useSetting } from '@/features/app/hooks/useSetting';
import { tableConfig } from '@/features/i18n/table.config';
import { AppDeleteConfirmDialog } from '@overridable/AppDeleteConfirmDialog';
import { TableArchiveDialog } from '@overridable/TableArchiveDialog';
import { useDownload } from '../../../hooks/useDownLoad';
import { TableImport } from '../../import-table';
import {
  markTableDeletedLocally,
  unmarkTableDeletedLocally,
} from '../../table/hooks/stale-table-fallback';
import { TableDuplicateConversionWarning } from '../../table-list/TableDuplicateConversionWarning';
import { useTableDuplicatePreview } from '../../table-list/useTableDuplicatePreview';
import { useTableHref } from '../../table-list/useTableHref';
import { TableTrash } from '../../trash/components/TableTrash';
import { TableTrashDialog } from '../../trash/components/TableTrashDialog';
import { APIDialog } from '../../view/tool-bar/APIDialog';
import type { TreeItemData } from '../base-node/hooks';
import {
  findAdjacentNonFolderNode,
  getNodeUrl,
  isResourceInSubtree,
  useBaseNodeCrud,
} from '../base-node/hooks';
import { useBaseNodeContext } from '../base-node/hooks/useBaseNodeContext';
import { BaseNodeInfoDialog } from './BaseNodeInfoDialog';
import {
  canShowSearchAccelerationSettings,
  getTableOperationMenuPermission,
  getTableRecordNavigation,
} from './BaseNodeMore.utils';
import { MoveNodeToBaseDialog } from './MoveNodeToBaseDialog';
import { NodeShareDialog } from './NodeShareDialog';
import {
  TableSearchAccelerationDialog,
  useAccelerationPermissions,
  useAccelerationStatus,
} from './TableSearchAccelerationDialog';

const useNode = (resourceId: string) => {
  const { treeItems } = useBaseNodeContext();
  return useMemo(
    () => Object.values(treeItems).find((item) => item.resourceId === resourceId),
    [treeItems, resourceId]
  );
};

// Menu item component for list variant (mobile)
const ListMenuItem = ({
  icon,
  label,
  onClick,
  destructive,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
}) => (
  <Button
    variant="ghost"
    className={cn(
      'h-auto w-full justify-start gap-3 rounded-none border-b p-3',
      destructive && 'text-destructive'
    )}
    onClick={onClick}
    disabled={disabled}
  >
    {icon}
    <span>{label}</span>
  </Button>
);

interface IBaseNodeMoreProps {
  children?: ReactNode;
  resourceType: BaseNodeResourceType;
  resourceId: string;

  className?: string;

  open?: boolean;
  setOpen?: (open: boolean) => void;

  // 'dropdown' for desktop, 'list' for mobile (renders flat list without dropdown wrapper)
  variant?: 'dropdown' | 'list';

  contentAlign?: 'start' | 'end';

  onRename?: () => void;
  /**
   * Opens the node's description. The table page passes it where its title block — the
   * description's usual home — is hidden (the native mobile app, the chat-first space shell),
   * so the menu is the way in.
   */
  onDescription?: () => void;
  /** `onProgress`, when given, hears how far a folder delete is as it goes. */
  onDelete?: (
    permanent: boolean,
    onProgress?: (progress: IDeleteBaseNodeProgress) => void
  ) => Promise<void>;
  onDuplicate?: (ro?: IDuplicateBaseNodeRo) => Promise<void>;

  // Success callbacks for customizing behavior after operations
  onCreateSuccess?: (node: IBaseNodeVo) => void;
  onDeleteSuccess?: (nodeId: string) => void;
  onDuplicateSuccess?: (node: IBaseNodeVo) => void;
  onUpdateSuccess?: (node: IBaseNodeVo) => void;

  extraActions?: Array<{
    id: string;
    label: string;
    Icon: ComponentType<{ className?: string }>;
    onClick: () => void;
    disabled?: boolean;
  }>;

  /** Star / Unstar, placed after Rename; a host that stars from the menu passes it. */
  star?: { starred: boolean; onToggle: () => void };

  /**
   * "Make a template" out of this node, placed after Duplicate. Set by BaseNodeMore itself
   * where templates are made in template projects and this project is one to extract from.
   */
  onMakeTemplate?: () => void;
}

/** The menu's "Make a template" entry, as a dropdown item or, on mobile, a list row. */
const MakeTemplateItem = ({ onClick, list }: { onClick: () => void; list?: boolean }) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const label = t('space:templateProject.make');
  if (list) {
    return (
      <ListMenuItem icon={<LayoutTemplate className="size-4" />} label={label} onClick={onClick} />
    );
  }
  return (
    <DropdownMenuItem onClick={onClick}>
      <LayoutTemplate className="me-2 size-4" />
      {label}
    </DropdownMenuItem>
  );
};

interface ITableOperationProps extends IBaseNodeMoreProps {
  onRecordClick: (recordId: string) => void;
}

interface ICommonOperationProps extends IBaseNodeMoreProps {
  children?: ReactNode;
  canRename?: boolean;
  canDelete?: boolean;
  canPermanentDelete?: boolean;
  canDuplicate?: boolean;
  canShare?: boolean;
  /** defaults to whatever allows removing the node from this project */
  canMoveToBase?: boolean;
  nodeTypeLabel: string;
  /** Replaces the plain delete confirm, e.g. with a preview of what goes with the node. */
  renderDeleteDialog?: (dialog: {
    permanent: boolean;
    isDeleting: boolean;
    /** How far the delete is, once it has said; it stays after a delete that stopped part way. */
    progress?: IDeleteBaseNodeProgress;
    onClose: () => void;
    onConfirm: () => void;
  }) => ReactNode;
}

/** Whether any of a menu group's entries shows. */
const anyOf = (...entries: unknown[]) => entries.some(Boolean);

/** The line between two menu groups, drawn only when both show something. */
const GroupSeparator = ({ above, below }: { above: boolean; below: boolean }) =>
  above && below ? <DropdownMenuSeparator /> : null;

/** The menu's Star / Unstar entry, as a dropdown item or, on mobile, a list row. */
const StarItem = ({
  star,
  list,
}: {
  star: NonNullable<IBaseNodeMoreProps['star']>;
  list?: boolean;
}) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const Icon = star.starred ? StarOff : Star;
  const label = star.starred ? t('space:pin.remove') : t('space:pin.add');
  if (list) {
    return (
      <ListMenuItem icon={<Icon className="size-4" />} label={label} onClick={star.onToggle} />
    );
  }
  return (
    <DropdownMenuItem onClick={star.onToggle}>
      <Icon className="me-2 size-4" />
      {label}
    </DropdownMenuItem>
  );
};

const CommonOperation = (props: ICommonOperationProps) => {
  const {
    resourceId,
    open,
    setOpen,
    onRename,
    onDescription,
    onDuplicate,
    onDelete,
    children,
    variant = 'dropdown',
    contentAlign = 'end',
    canRename = false,
    canDelete = false,
    canPermanentDelete = false,
    canDuplicate = false,
    canShare = false,
    canMoveToBase: canMoveToBaseProp,
    nodeTypeLabel,
    extraActions = [],
    star,
    onMakeTemplate,
    renderDeleteDialog,
    resourceType,
  } = props;
  const { t } = useTranslation(tableConfig.i18nNamespaces);

  const [duplicateSetting, setDuplicateSetting] = useState(false);
  const [deletePermanent, setDeletePermanent] = useState<boolean | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<IDeleteBaseNodeProgress>();
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [nodeInfoDialogOpen, setNodeInfoDialogOpen] = useState(false);
  const [moveToBaseOpen, setMoveToBaseOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const node = useNode(resourceId);
  const nodeName = node?.resourceMeta?.name;
  const shareNodeId = canShare && node ? node.id : undefined;
  const canMoveToBase = Boolean(node) && (canMoveToBaseProp ?? (canDelete || canPermanentDelete));

  const defaultName = useMemo(
    () => `${nodeName ?? nodeTypeLabel} ${t('space:baseModal.copy')}`,
    [nodeName, nodeTypeLabel, t]
  );

  const { mutateAsync: duplicateFn, isPending } = useMutation({
    mutationFn: async (ro?: IDuplicateBaseNodeRo) => onDuplicate?.(ro),
    onSuccess: () => setDuplicateSetting(false),
  });

  const handleDuplicateClick = useCallback(() => {
    setDuplicateSetting(true);
  }, []);

  const handleDelete = async () => {
    if (deletePermanent == null || isDeleting) return;

    setIsDeleting(true);
    setDeleteProgress(undefined);
    try {
      // Only a folder's own dialog has somewhere to show the progress.
      const showsProgress = renderDeleteDialog && resourceType === BaseNodeResourceType.Folder;
      await onDelete?.(deletePermanent, showsProgress ? setDeleteProgress : undefined);
      setDeletePermanent(null);
      setDeleteProgress(undefined);
    } catch {
      // The underlying mutation reports the error globally; keep the dialog open for retry.
    } finally {
      setIsDeleting(false);
    }
  };

  const duplicateDialog = duplicateSetting && canDuplicate && (
    <ConfirmDialog
      open={duplicateSetting}
      onOpenChange={setDuplicateSetting}
      title={`${t('common:actions.duplicate')} ${nodeName ?? nodeTypeLabel}`}
      cancelText={t('common:actions.cancel')}
      confirmText={t('common:actions.duplicate')}
      confirmLoading={isPending}
      content={
        <div className="flex flex-col space-y-2 text-sm">
          <div className="flex flex-col gap-2">
            <Label>
              {nodeTypeLabel} {t('common:name')}
            </Label>
            <Input ref={inputRef} defaultValue={defaultName} />
          </div>
        </div>
      }
      onCancel={() => setDuplicateSetting(false)}
      onConfirm={async () => {
        const name = inputRef.current?.value?.trim();
        if (!name) {
          toast.error(t('common:name') + ' ' + t('common:required'));
          return;
        }
        await duplicateFn({ name });
      }}
    />
  );

  const deleteDialog =
    deletePermanent != null &&
    (renderDeleteDialog?.({
      permanent: deletePermanent,
      isDeleting,
      progress: deleteProgress,
      onClose: () => {
        setDeletePermanent(null);
        setDeleteProgress(undefined);
      },
      onConfirm: handleDelete,
    }) ?? (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && setDeletePermanent(null)}
        title={`${t('common:actions.delete')} ${nodeTypeLabel.toLowerCase()}`}
        description={t('common:actions.deleteTip', { name: nodeName })}
        cancelText={t('common:actions.cancel')}
        confirmText={deletePermanent ? t('common:actions.delete') : t('common:trash.addToTrash')}
        confirmLoading={isDeleting}
        confirmDisabled={isDeleting}
        confirmButtonVariant={deletePermanent ? 'destructive' : 'default'}
        onCancel={() => setDeletePermanent(null)}
        onConfirm={handleDelete}
      />
    ));

  // The menu's groups: edit, info, then delete on its own.
  const hasEditGroup = anyOf(canRename, star, canDuplicate, onMakeTemplate, onDescription);
  const hasInfoGroup = anyOf(shareNodeId, node);
  const hasDeleteGroup = anyOf(canPermanentDelete, canDelete);
  const hasVisibleCommonActions = anyOf(hasEditGroup, hasInfoGroup, hasDeleteGroup);
  const hasCommonActions = hasVisibleCommonActions || canShare;

  if (!hasCommonActions && !extraActions.length) {
    return null;
  }

  // List variant for mobile - renders flat list
  if (variant === 'list') {
    return (
      <>
        {extraActions.map(({ id, label, Icon, onClick, disabled }) => (
          <ListMenuItem
            key={id}
            icon={<Icon className="size-4" />}
            label={label}
            onClick={onClick}
            disabled={disabled}
          />
        ))}
        {canRename && (
          <ListMenuItem
            icon={<Pen className="size-4" />}
            label={t('table:table.rename')}
            onClick={() => onRename?.()}
          />
        )}
        {star && <StarItem star={star} list />}
        {canDuplicate && (
          <ListMenuItem
            icon={<CopyPlus className="size-4" />}
            label={t('table:import.menu.duplicate')}
            onClick={handleDuplicateClick}
          />
        )}
        {onMakeTemplate && <MakeTemplateItem onClick={onMakeTemplate} list />}
        {onDescription && (
          <ListMenuItem
            icon={<AlignLeft className="size-4" />}
            label={t('common:resourceDescription.nodeDescription')}
            onClick={() => onDescription()}
          />
        )}
        {shareNodeId && (
          <ListMenuItem
            icon={<Share2 className="size-4" />}
            label={t('common:template.non.share')}
            onClick={() => setShareDialogOpen(true)}
          />
        )}
        {node && (
          <ListMenuItem
            icon={<Info className="size-4" />}
            label={t('table:baseNode.info.menu')}
            onClick={() => setNodeInfoDialogOpen(true)}
          />
        )}
        {canMoveToBase && (
          <ListMenuItem
            icon={<FolderInput className="size-4" />}
            label={t('table:baseNode.moveToBase.menu')}
            onClick={() => setMoveToBaseOpen(true)}
          />
        )}
        {canPermanentDelete && (
          <ListMenuItem
            icon={<Trash className="size-4" />}
            label={t('common:actions.permanentDelete')}
            onClick={() => setDeletePermanent(true)}
            destructive
          />
        )}
        {canDelete && (
          <ListMenuItem
            icon={<Trash className="size-4" />}
            label={t('common:actions.delete')}
            onClick={() => setDeletePermanent(false)}
          />
        )}
        {duplicateDialog}
        {deleteDialog}
        {shareNodeId && (
          <NodeShareDialog
            open={shareDialogOpen}
            onOpenChange={setShareDialogOpen}
            nodeId={shareNodeId}
          />
        )}
        {node && (
          <BaseNodeInfoDialog
            node={node}
            open={nodeInfoDialogOpen}
            onOpenChange={setNodeInfoDialogOpen}
          />
        )}
        {node && canMoveToBase && (
          <MoveNodeToBaseDialog
            node={node}
            open={moveToBaseOpen}
            onOpenChange={setMoveToBaseOpen}
          />
        )}
      </>
    );
  }

  // Dropdown variant for desktop
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent
          align={contentAlign}
          className="min-w-[160px]"
          onClick={(e) => e.stopPropagation()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {extraActions.map(({ id, label, Icon, onClick, disabled }) => (
            <DropdownMenuItem key={id} onClick={onClick} disabled={disabled}>
              <Icon className="me-2 size-4" />
              {label}
            </DropdownMenuItem>
          ))}
          {extraActions.length > 0 && hasVisibleCommonActions && <DropdownMenuSeparator />}
          {canRename && (
            <DropdownMenuItem onClick={() => onRename?.()}>
              <Pen className="me-2 size-4" />
              {t('table:table.rename')}
            </DropdownMenuItem>
          )}
          {star && <StarItem star={star} />}
          {canDuplicate && (
            <DropdownMenuItem onClick={handleDuplicateClick}>
              <CopyPlus className="me-2 size-4" />
              {t('table:import.menu.duplicate')}
            </DropdownMenuItem>
          )}
          {onMakeTemplate && <MakeTemplateItem onClick={onMakeTemplate} />}
          {onDescription && (
            <DropdownMenuItem onClick={() => onDescription()}>
              <AlignLeft className="me-2 size-4" />
              {t('common:resourceDescription.nodeDescription')}
            </DropdownMenuItem>
          )}
          <GroupSeparator above={hasEditGroup} below={hasInfoGroup} />
          {shareNodeId && (
            <DropdownMenuItem onClick={() => setShareDialogOpen(true)}>
              <Share2 className="me-2 size-4" />
              {t('common:template.non.share')}
            </DropdownMenuItem>
          )}
          {node && (
            <DropdownMenuItem onClick={() => setNodeInfoDialogOpen(true)}>
              <Info className="me-2 size-4" />
              {t('table:baseNode.info.menu')}
            </DropdownMenuItem>
          )}
          {canMoveToBase && (
            <DropdownMenuItem onClick={() => setMoveToBaseOpen(true)}>
              <FolderInput className="me-2 size-4" />
              {t('table:baseNode.moveToBase.menu')}
            </DropdownMenuItem>
          )}
          <GroupSeparator above={anyOf(hasEditGroup, hasInfoGroup)} below={hasDeleteGroup} />
          {canPermanentDelete && (
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => setDeletePermanent(true)}
            >
              <Trash className="me-2 size-4" />
              {t('common:actions.permanentDelete')}
            </DropdownMenuItem>
          )}
          {canDelete && (
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => setDeletePermanent(false)}
            >
              <Trash className="me-2 size-4" />
              {t('common:actions.delete')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {duplicateDialog}
      {deleteDialog}
      {shareNodeId && (
        <NodeShareDialog
          open={shareDialogOpen}
          onOpenChange={setShareDialogOpen}
          nodeId={shareNodeId}
        />
      )}
      {node && (
        <BaseNodeInfoDialog
          node={node}
          open={nodeInfoDialogOpen}
          onOpenChange={setNodeInfoDialogOpen}
        />
      )}
      {node && canMoveToBase && (
        <MoveNodeToBaseDialog node={node} open={moveToBaseOpen} onOpenChange={setMoveToBaseOpen} />
      )}
    </>
  );
};

export const DashboardOperation = (props: IBaseNodeMoreProps) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const permission = useBasePermission();
  const { disallowDashboard } = useSetting();
  const canRename = Boolean(permission?.['base|update']);
  const canDelete = Boolean(permission?.['base|update']);
  const canPermanentDelete = false;
  const canDuplicate = Boolean(permission?.['base|update'] && !disallowDashboard);
  const canShare = Boolean(permission?.['base|update']);

  return (
    <CommonOperation
      {...props}
      nodeTypeLabel={t('common:noun.dashboard')}
      canRename={canRename}
      canDelete={canDelete}
      canPermanentDelete={canPermanentDelete}
      canDuplicate={canDuplicate}
      canShare={canShare}
    />
  );
};

export const WorkflowOperation = (props: IBaseNodeMoreProps) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const permission = useBasePermission();
  const canRename = Boolean(permission?.['automation|update']);
  const canDelete = Boolean(permission?.['automation|delete']);
  const canPermanentDelete = false;
  const canDuplicate = Boolean(permission?.['automation|create']);
  const canShare = Boolean(permission?.['base|update']);

  return (
    <CommonOperation
      {...props}
      nodeTypeLabel={t('common:noun.automation')}
      canRename={canRename}
      canDelete={canDelete}
      canPermanentDelete={canPermanentDelete}
      canDuplicate={canDuplicate}
      canShare={canShare}
    />
  );
};

export const RoutineOperation = (props: IBaseNodeMoreProps) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const permission = useBasePermission();
  const canRename = Boolean(permission?.['routine|update']);
  const canDelete = Boolean(permission?.['routine|delete']);
  const canPermanentDelete = false;
  const canDuplicate = Boolean(permission?.['routine|create']);
  const canShare = Boolean(permission?.['base|update']);

  return (
    <CommonOperation
      {...props}
      nodeTypeLabel={t('common:noun.routine')}
      canRename={canRename}
      canDelete={canDelete}
      canPermanentDelete={canPermanentDelete}
      canDuplicate={canDuplicate}
      canShare={canShare}
    />
  );
};

export const AppOperation = (props: IBaseNodeMoreProps) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const permission = useBasePermission();
  const node = useNode(props.resourceId);
  // A published app goes offline the moment it is deleted, and restoring it does not republish it.
  const published = Boolean(
    (node?.resourceMeta as IBaseNodeAppResourceMeta | undefined)?.publicUrl
  );

  const canRename = Boolean(permission?.['app|update']);
  const canDelete = Boolean(permission?.['app|delete']);
  const canPermanentDelete = false;
  const canDuplicate = Boolean(permission?.['app|create']);
  const canShare = Boolean(permission?.['base|update']);

  return (
    <CommonOperation
      {...props}
      nodeTypeLabel={t('common:noun.app')}
      canRename={canRename}
      canDelete={canDelete}
      canPermanentDelete={canPermanentDelete}
      canDuplicate={canDuplicate}
      canShare={canShare}
      renderDeleteDialog={({ isDeleting, onClose, onConfirm }) => (
        <AppDeleteConfirmDialog
          open
          appId={props.resourceId}
          appName={node?.resourceMeta?.name ?? ''}
          published={published}
          isDeleting={isDeleting}
          onOpenChange={(open) => !open && onClose()}
          onConfirm={onConfirm}
        />
      )}
    />
  );
};

export const FolderOperation = (props: IBaseNodeMoreProps) => {
  const { resourceId } = props;
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const { treeItems } = useBaseNodeContext();
  const node = useMemo(
    () => Object.values(treeItems).find((n) => n.resourceId === resourceId),
    [treeItems, resourceId]
  );
  const permission = useBasePermission();
  const canRename = Boolean(permission?.['base|update']);
  // A folder goes to the trash with everything in it; there is no permanent delete here.
  const canDelete = Boolean(permission?.['base|update']);
  const canPermanentDelete = false;
  const canDuplicate = false;
  const canShare = Boolean(permission?.['base|update']);
  const canMoveToBase = Boolean(permission?.['base|update']);
  const hasContents = Boolean(node?.children?.length);

  return (
    <CommonOperation
      {...props}
      nodeTypeLabel={t('common:noun.folder')}
      canRename={canRename}
      canDelete={canDelete}
      canPermanentDelete={canPermanentDelete}
      canDuplicate={canDuplicate}
      canShare={canShare}
      canMoveToBase={canMoveToBase}
      renderDeleteDialog={
        hasContents && node
          ? ({ isDeleting, progress, onClose, onConfirm }) => (
              <FolderDeleteConfirmDialog
                open
                nodeId={node.id}
                folderName={node.resourceMeta?.name ?? ''}
                isDeleting={isDeleting}
                progress={progress}
                onOpenChange={(open) => !open && onClose()}
                onConfirm={onConfirm}
              />
            )
          : undefined
      }
    />
  );
};

interface TableDuplicatePreviewEvidenceProps extends OperationPreviewPanelProps {
  useV2: boolean;
  affectedFields?: IDuplicateTableCheckVo['affectedFields'];
}

const TableDuplicatePreviewEvidence = ({
  useV2,
  affectedFields,
  ...previewProps
}: TableDuplicatePreviewEvidenceProps) => {
  if (!useV2) {
    return <TableDuplicateConversionWarning fields={affectedFields} />;
  }

  return <OperationPreviewPanel {...previewProps} />;
};

function SearchAccelerationMenuItem({ mobile, onClick }: { mobile: boolean; onClick: () => void }) {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const label = t('table:searchAcceleration.title');
  return mobile ? (
    <ListMenuItem icon={<Search className="size-4" />} label={label} onClick={onClick} />
  ) : (
    <DropdownMenuItem onClick={onClick}>
      <Search className="me-2 size-4" />
      {label}
    </DropdownMenuItem>
  );
}

function ExistingSearchAccelerationItem({
  baseId,
  tableId,
  spaceId,
  children,
}: {
  baseId: string;
  tableId: string;
  spaceId: string;
  children: ReactNode;
}) {
  const access = useAccelerationPermissions(baseId, tableId, spaceId);
  const status = useAccelerationStatus(baseId, tableId, false, access.canWrite);
  return access.canWrite && status.isSuccess && status.data.intentState !== 'disabled'
    ? children
    : null;
}

const useSearchAccelerationSettings = (
  tableId: string,
  tableName: string,
  canRead: boolean | undefined,
  canUpdate: boolean | undefined,
  mobile: boolean,
  menuOpen: boolean
) => {
  const base = useBase();
  const { forceV2All } = useEnv();
  const shareUrlPrefix = useShareUrlPrefix();
  const anonymous = useIsAnonymous();
  const readOnlyPreview = useIsReadOnlyPreview();
  const [open, setOpen] = useState(false);
  const baseId = base?.id ?? '';
  const memberSurface = canRead && !shareUrlPrefix && !anonymous && !readOnlyPreview;
  const shouldCheck = Boolean(baseId && memberSurface && (mobile || menuOpen));
  const eligible = canShowSearchAccelerationSettings({
    base,
    forceV2All,
    canRead,
    isShared: Boolean(shareUrlPrefix),
    anonymous,
    readOnlyPreview,
  });
  const admission = useQuery({
    queryKey: ['table-search-admission', baseId, tableId],
    queryFn: () => getTableSearchAdmission(baseId, tableId).then((res) => res.data),
    enabled: eligible && (shouldCheck || open),
    retry: false,
    staleTime: 10_000,
    gcTime: 10_000,
    meta: { preventGlobalError: true },
  });

  const applicable = eligible && admission.isSuccess && admission.data.applicable;
  // Look up existing intent for managers only, even when admission no longer applies.
  const checkExisting =
    shouldCheck &&
    canUpdate === true &&
    base?.searchAccelerationSwitchEnabled !== undefined &&
    (!eligible || (!admission.isPending && !admission.isFetching && !applicable));
  if (!base || !memberSurface) return {};
  const item = <SearchAccelerationMenuItem mobile={mobile} onClick={() => setOpen(true)} />;
  const existingItem = checkExisting ? (
    <ExistingSearchAccelerationItem baseId={baseId} tableId={tableId} spaceId={base.spaceId}>
      {item}
    </ExistingSearchAccelerationItem>
  ) : null;
  return {
    item: applicable ? item : existingItem,
    dialog: open && (
      <TableSearchAccelerationDialog
        key={tableId}
        baseId={base.id}
        tableId={tableId}
        tableName={tableName}
        spaceId={base.spaceId}
        searchRequired={applicable && admission.data?.required}
        allowEnable={applicable}
        switchEnabled={base.searchAccelerationSwitchEnabled === true}
        onOpenChange={setOpen}
      />
    ),
  };
};

export const TableOperation = (props: ITableOperationProps) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const {
    resourceId,
    open = menuOpen,
    setOpen = setMenuOpen,
    onRename,
    onDescription,
    children,
    onDelete,
    onDuplicate,
    onRecordClick,
    variant = 'dropdown',
    contentAlign = 'end',
    star,
    onMakeTemplate,
  } = props;

  const baseId = useBaseId() as string;
  const tables = useTables();
  const queryClient = useQueryClient();
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const basePermission = useBasePermission();
  const canTableRecordHistoryRead = basePermission?.['table_record_history|read'];
  const canTableTrashRead = basePermission?.['table|trash_read'];
  const baseUsage = useBaseUsage();
  const {
    archiveUnlocked,
    badge: archiveUpgradeBadge,
    needsUpgrade: archiveNeedsUpgrade,
    handleUpgradeClick: onArchiveUpgradeClick,
  } = useArchiveUpsell(baseUsage);
  const canTableArchiveRead = Boolean(basePermission?.['table|archive_read'] && archiveUnlocked);
  const node = useNode(resourceId);
  const nodeId = node?.id ?? '';
  const loginApps = useMemo(() => {
    const meta = node?.resourceMeta as IBaseNodeTableResourceMeta | undefined;
    if (meta?.loginApps?.length) return meta.loginApps;
    if (meta?.loginAppId) return [{ id: meta.loginAppId, name: '' }];
  }, [node]);

  const router = useRouter();
  const [apiDialogOpen, setApiDialogOpen] = useState(false);
  const [tableHistoryDialogOpen, setTableHistoryDialogOpen] = useState(false);
  const [tableTrashDialogOpen, setTableTrashDialogOpen] = useState(false);
  const [tableArchiveDialogOpen, setTableArchiveDialogOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [importVisible, setImportVisible] = useState(false);
  const [duplicateSetting, setDuplicateSetting] = useState(false);
  const [importType, setImportType] = useState(SUPPORTEDTYPE.CSV);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [nodeInfoDialogOpen, setNodeInfoDialogOpen] = useState(false);
  const [moveToBaseOpen, setMoveToBaseOpen] = useState(false);
  const table = useMemo(() => tables.find((t) => t.id === resourceId), [tables, resourceId]);
  const tableName = table?.name ?? node?.resourceMeta?.name ?? resourceId;
  const acceleration = useSearchAccelerationSettings(
    resourceId,
    tableName,
    table?.permission?.['table|read'],
    table?.permission?.['table|update'],
    variant === 'list',
    open
  );
  const { trigger } = useDownload({ downloadUrl: `/api/export/${resourceId}`, key: 'table' });

  const defaultTableName = useMemo(
    () =>
      getUniqName(
        `${tableName} ${t('space:baseModal.copy')}`,
        tables.map((t) => t.name)
      ),
    [t, tableName, tables]
  );

  const [duplicateOption, setDuplicateOption] = useState({
    name: defaultTableName,
    includeRecords: true,
  });

  const menuPermission = useMemo(
    () =>
      getTableOperationMenuPermission({
        table,
        nodeExists: Boolean(node),
        basePermission,
        canTableRecordHistoryRead,
        canTableTrashRead,
        canTableArchiveRead,
      }),
    [basePermission, canTableRecordHistoryRead, canTableTrashRead, canTableArchiveRead, node, table]
  );

  const shareNodeId = menuPermission.shareTable && node ? node.id : undefined;

  const deleteTable = async (permanent: boolean) => {
    if (!resourceId || isDeleting) return;

    setIsDeleting(true);
    // Before the request, not after: the realtime deletion op can reach this
    // window ahead of the HTTP response, and stale-table recovery must know
    // the deletion is ours (see stale-table-fallback).
    markTableDeletedLocally(resourceId);
    try {
      await onDelete?.(permanent);
      setDeleteConfirm(false);
      queryClient.invalidateQueries({ queryKey: ReactQueryKeys.getTrashItems(baseId as string) });
    } catch {
      // The underlying mutation reports the error globally; keep the dialog open for retry.
      unmarkTableDeletedLocally(resourceId);
    } finally {
      setIsDeleting(false);
    }
  };

  const duplicateName = duplicateOption.name.trim() || defaultTableName;
  const duplicatePreview = useTableDuplicatePreview(
    baseId,
    resourceId,
    { name: duplicateName, includeRecords: duplicateOption.includeRecords },
    duplicateSetting && Boolean(baseId && resourceId)
  );

  const handleDuplicateClick = () => {
    setDuplicateOption((prev) => ({ ...prev, name: defaultTableName }));
    setDuplicateSetting(true);
  };

  const { mutateAsync: duplicateTableFn, isPending: isLoading } = useMutation<
    void,
    IHttpError,
    IDuplicateBaseNodeRo | undefined
  >({
    mutationFn: async (ro?: IDuplicateBaseNodeRo) => onDuplicate?.(ro),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ReactQueryKeys.tableList(baseId as string),
      });
      setDuplicateSetting(false);
    },
    onError: (error) => {
      // Over-limit duplication is billing feedback, not a cross-space warning.
      if (error.status === 402) {
        useUsageLimitModalStore.setState({
          modalType: UsageLimitModalType.Upgrade,
          modalOpen: true,
          trigger: getUsageLimitTriggerFromError(UsageLimitTrigger.Server402, error),
        });
        return;
      }
      toast.error(error.message);
    },
    // Keep billing feedback and mutation errors local to this menu.
    meta: { preventGlobalError: true },
  });

  if (!table && !node) {
    return null;
  }

  if (!nodeId && !Object.values(menuPermission).some(Boolean)) {
    return null;
  }

  // Dialogs - shared between both variants
  const dialogs = (
    <>
      {node && menuPermission.deleteTable && (
        <MoveNodeToBaseDialog node={node} open={moveToBaseOpen} onOpenChange={setMoveToBaseOpen} />
      )}
      {importVisible && (
        <TableImport
          open={importVisible}
          tableId={resourceId}
          fileType={importType}
          onOpenChange={(visible: boolean) => setImportVisible(visible)}
        />
      )}

      {deleteConfirm && (
        <TableDeleteConfirmDialog
          open={deleteConfirm}
          tableId={resourceId}
          tableName={tableName}
          isDeleting={isDeleting}
          mode="soft"
          loginApps={loginApps}
          onOpenChange={setDeleteConfirm}
          onConfirm={() => deleteTable(false)}
        />
      )}

      {duplicateSetting && (
        <ConfirmDialog
          open={duplicateSetting}
          onOpenChange={setDuplicateSetting}
          title={`${t('common:actions.duplicate')} ${tableName}`}
          cancelText={t('common:actions.cancel')}
          confirmText={
            duplicatePreview.affectedFields?.length
              ? t('table:crossSpace.convertAndDuplicate')
              : t('common:actions.duplicate')
          }
          confirmDisabled={isLoading || !duplicatePreview.canConfirm}
          confirmLoading={isLoading}
          content={
            <div className="flex flex-col space-y-2 text-sm">
              <div className="flex flex-col gap-2">
                <Label>
                  {t('common:noun.table')} {t('common:name')}
                </Label>
                <Input
                  value={duplicateOption.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    setDuplicateOption((prev) => ({ ...prev, name }));
                  }}
                />
              </div>
              <div className="flex items-center gap-1">
                <Switch
                  id="include-record"
                  checked={duplicateOption.includeRecords}
                  onCheckedChange={(val) => {
                    setDuplicateOption((prev) => ({ ...prev, includeRecords: val }));
                  }}
                />
                <Label htmlFor="include-record">{t('table:import.menu.includeRecords')}</Label>
              </div>
              <TableDuplicatePreviewEvidence
                useV2={duplicatePreview.useV2}
                affectedFields={duplicatePreview.affectedFields}
                preview={duplicatePreview.preview.data}
                error={duplicatePreview.preview.error}
                isLoading={
                  duplicatePreview.preview.isPending || duplicatePreview.preview.isFetching
                }
                onRetry={() => void duplicatePreview.preview.refetch()}
              />
            </div>
          }
          onCancel={() => setDuplicateSetting(false)}
          onConfirm={async () => {
            if (isLoading || !duplicatePreview.canConfirm) return;
            await duplicateTableFn({
              name: duplicateName,
              includeRecords: duplicateOption.includeRecords,
            });
          }}
        />
      )}

      {menuPermission.tableRecordHistory && (
        <Dialog open={tableHistoryDialogOpen} onOpenChange={setTableHistoryDialogOpen}>
          <DialogContent
            className="flex max-w-4xl flex-col gap-0 p-0 outline-none focus:outline-none focus-visible:outline-none"
            style={{ height: 'calc(100% - 100px)' }}
          >
            <DialogHeader className="border-b p-4">
              <DialogTitle>{t('table:table.tableRecordHistory')}</DialogTitle>
            </DialogHeader>
            <RecordHistory tableId={resourceId} onRecordClick={onRecordClick} />
          </DialogContent>
        </Dialog>
      )}

      {menuPermission.tableTrash && (
        <TableTrashDialog
          open={tableTrashDialogOpen}
          onOpenChange={setTableTrashDialogOpen}
          tableId={resourceId}
        />
      )}

      {menuPermission.tableArchive && !archiveNeedsUpgrade && (
        <TableArchiveDialog
          open={tableArchiveDialogOpen}
          onOpenChange={setTableArchiveDialogOpen}
          tableId={resourceId}
        />
      )}

      {acceleration.dialog}

      {apiDialogOpen && (
        <APIDialog tableId={resourceId} open={apiDialogOpen} setOpen={setApiDialogOpen}>
          <span className="hidden text-sm">API</span>
        </APIDialog>
      )}

      {shareNodeId && (
        <NodeShareDialog
          open={shareDialogOpen}
          onOpenChange={setShareDialogOpen}
          nodeId={shareNodeId}
        />
      )}
      {node && (
        <BaseNodeInfoDialog
          node={node}
          open={nodeInfoDialogOpen}
          onOpenChange={setNodeInfoDialogOpen}
        />
      )}
    </>
  );

  // List variant for mobile - renders flat list without dropdown wrapper
  if (variant === 'list') {
    return (
      <>
        {menuPermission.updateTable && (
          <ListMenuItem
            icon={<Pen className="size-4" />}
            label={t('table:table.rename')}
            onClick={() => onRename?.()}
          />
        )}
        {star && <StarItem star={star} list />}
        {menuPermission.duplicateTable && (
          <ListMenuItem
            icon={<CopyPlus className="size-4" />}
            label={t('table:import.menu.duplicate')}
            onClick={handleDuplicateClick}
          />
        )}
        {onMakeTemplate && <MakeTemplateItem onClick={onMakeTemplate} list />}
        {onDescription && (
          <ListMenuItem
            icon={<AlignLeft className="size-4" />}
            label={t('common:resourceDescription.nodeDescription')}
            onClick={() => onDescription()}
          />
        )}
        {menuPermission.exportTable && (
          <ListMenuItem
            icon={<Download className="size-4" />}
            label={t('table:import.menu.downAsCsv')}
            onClick={() => trigger?.()}
          />
        )}
        {menuPermission.importTable && (
          <>
            <ListMenuItem
              icon={<FileCsv className="size-4" />}
              label={t('table:import.menu.importCsvData')}
              onClick={() => {
                setImportVisible(true);
                setImportType(SUPPORTEDTYPE.CSV);
              }}
            />
            <ListMenuItem
              icon={<FileExcel className="size-4" />}
              label={t('table:import.menu.importExcelData')}
              onClick={() => {
                setImportVisible(true);
                setImportType(SUPPORTEDTYPE.EXCEL);
              }}
            />
          </>
        )}
        {acceleration.item}
        {menuPermission.apiTable && (
          <ListMenuItem
            icon={<Code2 className="size-4" />}
            label="API"
            onClick={() => setApiDialogOpen(true)}
          />
        )}
        {menuPermission.tableRecordHistory && (
          <Sheet modal={true}>
            <SheetTrigger asChild>
              <Button
                variant="ghost"
                className="h-auto w-full justify-start gap-3 rounded-none border-b p-3"
              >
                <History className="size-4" />
                <span>{t('sdk:noun.recordHistory')}</span>
              </Button>
            </SheetTrigger>
            <SheetContent
              className="h-5/6 overflow-hidden rounded-t-lg p-0"
              side="bottom"
              closeable={false}
            >
              <SheetHeader className="h-16 justify-center border-b text-2xl">
                {t('table:table.tableRecordHistory')}
              </SheetHeader>
              <RecordHistory tableId={resourceId} onRecordClick={onRecordClick} />
            </SheetContent>
          </Sheet>
        )}
        {menuPermission.tableTrash && (
          <Sheet modal={true}>
            <SheetTrigger asChild>
              <Button
                variant="ghost"
                className="h-auto w-full justify-start gap-3 rounded-none border-b p-3"
              >
                <Trash className="size-4" />
                <span>{t('common:noun.trash')}</span>
              </Button>
            </SheetTrigger>
            <SheetContent
              className="h-5/6 overflow-hidden rounded-t-lg p-0"
              side="bottom"
              closeable={false}
            >
              <SheetHeader className="h-16 justify-center border-b text-2xl">
                {t('table:tableTrash.title')}
              </SheetHeader>
              <TableTrash tableId={resourceId} />
            </SheetContent>
          </Sheet>
        )}
        {shareNodeId && (
          <ListMenuItem
            icon={<Share2 className="size-4" />}
            label={t('common:template.non.share')}
            onClick={() => setShareDialogOpen(true)}
          />
        )}
        {node && (
          <ListMenuItem
            icon={<Info className="size-4" />}
            label={t('table:baseNode.info.menu')}
            onClick={() => setNodeInfoDialogOpen(true)}
          />
        )}
        {node && menuPermission.deleteTable && (
          <ListMenuItem
            icon={<FolderInput className="size-4" />}
            label={t('table:baseNode.moveToBase.menu')}
            onClick={() => setMoveToBaseOpen(true)}
          />
        )}
        {menuPermission.deleteTable && (
          <ListMenuItem
            icon={<Trash className="size-4" />}
            label={t('common:actions.delete')}
            onClick={() => setDeleteConfirm(true)}
            destructive
          />
        )}
        {dialogs}
      </>
    );
  }

  // The menu's groups: edit, data, info, then delete on its own.
  const hasEditGroup = anyOf(
    onDescription,
    menuPermission.updateTable,
    star,
    menuPermission.duplicateTable,
    onMakeTemplate
  );
  const hasDataGroup = anyOf(
    menuPermission.exportTable,
    menuPermission.importTable,
    menuPermission.apiTable,
    menuPermission.tableRecordHistory,
    menuPermission.tableTrash,
    menuPermission.tableArchive,
    loginApps?.length
  );
  const hasInfoGroup = anyOf(shareNodeId, node);

  // Dropdown variant for desktop
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent
          align={contentAlign}
          className="min-w-[160px]"
          onClick={(e) => e.stopPropagation()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {menuPermission.updateTable && (
            <DropdownMenuItem onClick={() => onRename?.()}>
              <Pen className="me-2 size-4" />
              {t('table:table.rename')}
            </DropdownMenuItem>
          )}
          {star && <StarItem star={star} />}
          {menuPermission.duplicateTable && (
            <DropdownMenuItem
              disabled={isLoading}
              onClick={(e) => {
                e.preventDefault();
                handleDuplicateClick();
              }}
            >
              <CopyPlus className="me-2 size-4" />
              {t('table:import.menu.duplicate')}
            </DropdownMenuItem>
          )}
          {onMakeTemplate && <MakeTemplateItem onClick={onMakeTemplate} />}
          {onDescription && (
            <DropdownMenuItem onClick={() => onDescription()}>
              <AlignLeft className="me-2 size-4" />
              {t('common:resourceDescription.nodeDescription')}
            </DropdownMenuItem>
          )}
          <GroupSeparator above={hasEditGroup} below={hasDataGroup} />

          {menuPermission.exportTable && (
            <DropdownMenuItem onClick={() => trigger?.()}>
              <Download className="me-2 size-4" />
              {t('table:import.menu.downAsCsv')}
            </DropdownMenuItem>
          )}
          {menuPermission.importTable && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FileInputIcon className="me-2 size-4" />
                <span>{t('table:import.menu.importData')}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuPortal>
                <DropdownMenuSubContent>
                  <DropdownMenuItem
                    onClick={() => {
                      setImportVisible(true);
                      setImportType(SUPPORTEDTYPE.CSV);
                    }}
                  >
                    <FileCsv className="me-2 size-4" />
                    <span>{t('table:import.menu.csvFile')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => {
                      setImportVisible(true);
                      setImportType(SUPPORTEDTYPE.EXCEL);
                    }}
                  >
                    <FileExcel className="me-2 size-4" />
                    <span>{t('table:import.menu.excelFile')}</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuPortal>
            </DropdownMenuSub>
          )}

          {acceleration.item}

          {menuPermission.apiTable && (
            <DropdownMenuItem onClick={() => setApiDialogOpen(true)}>
              <Code2 className="me-2 size-4" />
              API
            </DropdownMenuItem>
          )}

          {(menuPermission.tableRecordHistory ||
            menuPermission.tableTrash ||
            menuPermission.tableArchive) && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <History className="me-2 size-4" />
                <span>{t('sdk:noun.history')}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuPortal>
                <DropdownMenuSubContent>
                  {menuPermission.tableRecordHistory && (
                    <DropdownMenuItem
                      onClick={() => {
                        setTableHistoryDialogOpen(true);
                      }}
                    >
                      <History className="me-1 size-4" />
                      {t('sdk:noun.recordHistory')}
                    </DropdownMenuItem>
                  )}
                  {menuPermission.tableTrash && (
                    <DropdownMenuItem
                      onClick={() => {
                        setTableTrashDialogOpen(true);
                      }}
                    >
                      <Trash className="me-1 size-4" />
                      {t('common:noun.trash')}
                    </DropdownMenuItem>
                  )}
                  {menuPermission.tableArchive && (
                    <DropdownMenuItem
                      onClick={() => {
                        if (archiveNeedsUpgrade) {
                          onArchiveUpgradeClick();
                          return;
                        }
                        setTableArchiveDialogOpen(true);
                      }}
                    >
                      <Archive className="me-1 size-4" />
                      {t('table:tableArchive.menuTitle')}
                      {archiveUpgradeBadge && (
                        <span className="pointer-events-none ms-auto flex items-center ps-2">
                          {archiveUpgradeBadge}
                        </span>
                      )}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuPortal>
            </DropdownMenuSub>
          )}

          {loginApps && loginApps.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <ShieldCheck className="me-2 size-4" />
                <span>{t('table:table.linkedApps')}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuPortal>
                <DropdownMenuSubContent className="max-w-48">
                  {loginApps.map((app) => (
                    <DropdownMenuItem
                      key={app.id}
                      onClick={() => router.push(`/base/${baseId}/app/${app.id}`)}
                    >
                      <AppWindowMacIcon className="me-2 size-4 shrink-0" />
                      <span className="truncate">{app.name || app.id}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuPortal>
            </DropdownMenuSub>
          )}

          <GroupSeparator above={anyOf(hasEditGroup, hasDataGroup)} below={hasInfoGroup} />
          {shareNodeId && (
            <DropdownMenuItem onClick={() => setShareDialogOpen(true)}>
              <Share2 className="me-2 size-4" />
              {t('common:template.non.share')}
            </DropdownMenuItem>
          )}

          {node && (
            <DropdownMenuItem onClick={() => setNodeInfoDialogOpen(true)}>
              <Info className="me-2 size-4" />
              {t('table:baseNode.info.menu')}
            </DropdownMenuItem>
          )}

          {node && menuPermission.deleteTable && (
            <DropdownMenuItem onClick={() => setMoveToBaseOpen(true)}>
              <FolderInput className="me-2 size-4" />
              {t('table:baseNode.moveToBase.menu')}
            </DropdownMenuItem>
          )}
          <GroupSeparator
            above={anyOf(hasEditGroup, hasDataGroup, hasInfoGroup)}
            below={Boolean(menuPermission.deleteTable)}
          />
          {menuPermission.deleteTable && (
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => setDeleteConfirm(true)}
            >
              <Trash className="me-2 size-4" />
              {t('common:actions.delete')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {dialogs}
    </>
  );
};

const getNode = (treeItems: Record<string, TreeItemData>, resourceId: string) => {
  return Object.values(treeItems).find((node) => node.resourceId === resourceId);
};

export const BaseNodeMore = (props: IBaseNodeMoreProps) => {
  const {
    resourceType,
    resourceId,
    children,
    onDelete,
    onDuplicate,
    onCreateSuccess: onCreateSuccessProp,
    onDeleteSuccess: onDeleteSuccessProp,
    onDuplicateSuccess: onDuplicateSuccessProp,
    onUpdateSuccess: onUpdateSuccessProp,
    ...rest
  } = props;
  const router = useRouter();
  const { treeItems } = useBaseNodeContext();
  const { hrefMap: tableHrefMap, viewIdMap: tableViewIdsMap } = useTableHref();
  const queryClient = useQueryClient();
  const baseResource = useBaseResource();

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
  const { baseId } = baseResource;
  const base = useBase() as ReturnType<typeof useBase> | undefined;
  const { project: templateProjectHost } = useContext(TemplateHostContext);
  const [makeTemplateOpen, setMakeTemplateOpen] = useState(false);
  const canMakeTemplate = Boolean(
    templateProjectHost &&
    base &&
    !base.restrictedAuthority &&
    hasPermission(base.role, 'base|update')
  );
  // One answer per project, shared with the sidebar header that asked first.
  const templateInfo = useTemplateProjectInfo(baseId, canMakeTemplate);
  const showMakeTemplate =
    canMakeTemplate &&
    Boolean(templateInfo) &&
    !templateInfo?.isTemplateProject &&
    !templateInfo?.isTrialCopy;

  const onRecordClick = useCallback(
    (recordId: string) => {
      const navigation = getTableRecordNavigation({
        activeTableId:
          baseResource.resourceType === BaseNodeResourceType.Table
            ? baseResource.tableId
            : undefined,
        targetTableId: resourceId,
        targetTableHref: tableHrefMap[resourceId],
        targetViewId: tableViewIdsMap[resourceId],
        currentPathname: router.pathname,
        currentQuery: router.query,
        recordId,
      });
      if (!navigation) return;

      // the record's panel comes back on top of a new-record draft, also when it is open already
      raiseRecordPanel(resourceId, recordId);
      router.push(navigation.url, undefined, { shallow: navigation.shallow });
    },
    [baseResource, resourceId, router, tableHrefMap, tableViewIdsMap]
  );

  const createSuccefulyCallback = useCallback(
    (node: IBaseNodeVo) => {
      const { resourceType, resourceId, resourceMeta } = node;
      const viewId =
        resourceType === BaseNodeResourceType.Table ? resourceMeta?.defaultViewId : undefined;

      const url = getNodeUrl({
        baseId,
        resourceType,
        resourceId,
        viewId,
      });
      if (url) {
        if (resourceType === BaseNodeResourceType.Table) {
          router.push(url, undefined, { shallow: Boolean(viewId) });
        } else {
          router.push(url, undefined, { shallow: true });
        }
      }
    },
    [baseId, router]
  );

  const duplicateSuccessCallback = useCallback(
    (node: IBaseNodeVo) => {
      const { resourceType, resourceId, resourceMeta } = node;
      const viewId =
        resourceType === BaseNodeResourceType.Table ? resourceMeta?.defaultViewId : undefined;
      const url = getNodeUrl({
        baseId,
        resourceType,
        resourceId,
        viewId,
      });
      if (url) {
        if (resourceType === BaseNodeResourceType.Table) {
          router.push(url, undefined, { shallow: Boolean(viewId) });
        } else {
          router.push(url, undefined, { shallow: true });
        }
      }
    },
    [baseId, router]
  );

  const deleteSuccessCallback = useCallback(
    (nodeId: string) => {
      // A deleted folder takes the open resource with it when that resource is inside.
      const isFolder = resourceType === BaseNodeResourceType.Folder;
      const removesCurrent = isFolder
        ? Boolean(currentResourceId) && isResourceInSubtree(treeItems, nodeId, currentResourceId!)
        : resourceId === currentResourceId;
      if (!removesCurrent) {
        return;
      }

      // replace, not push: the deleted node's URL must not stay in history
      // as the next Back target.
      const adjacentNode = findAdjacentNonFolderNode(treeItems, nodeId, { skipSubtree: isFolder });
      if (!adjacentNode) {
        router.replace(`/base/${baseId}`, undefined, { shallow: true });
        return;
      }

      const { resourceType: adjResourceType, resourceId: adjResourceId } = adjacentNode;
      if (adjResourceType === BaseNodeResourceType.Table) {
        const viewId = tableViewIdsMap[adjResourceId];
        const url = tableHrefMap[adjResourceId];
        if (url) {
          router.replace({ pathname: url }, undefined, {
            shallow: Boolean(viewId),
          });
          return;
        }
      }

      const url = getNodeUrl({
        baseId,
        resourceType: adjResourceType,
        resourceId: adjResourceId,
      });
      if (url) {
        // A table URL without a view id needs getServerSideProps to resolve
        // the view, so it must not be a shallow navigation.
        router.replace(url, undefined, {
          shallow: adjResourceType !== BaseNodeResourceType.Table,
        });
      }
    },
    [
      resourceType,
      resourceId,
      currentResourceId,
      treeItems,
      baseId,
      router,
      tableHrefMap,
      tableViewIdsMap,
    ]
  );

  const updateSuccefulyCallback = useCallback(
    (node: IBaseNodeVo) => {
      const { resourceType, resourceId } = node;
      switch (resourceType) {
        case BaseNodeResourceType.Dashboard:
          queryClient.invalidateQueries({ queryKey: ReactQueryKeys.getDashboard(resourceId) });
          break;
        case BaseNodeResourceType.Workflow:
          queryClient.invalidateQueries({
            queryKey: ReactQueryKeys.workflowItem(baseId, resourceId),
          });
          break;
        case BaseNodeResourceType.Routine:
          queryClient.invalidateQueries({
            queryKey: ReactQueryKeys.routineItem(baseId, resourceId),
          });
          break;
        case BaseNodeResourceType.App:
          queryClient.invalidateQueries({ queryKey: ReactQueryKeys.getApp(baseId, resourceId) });
          break;
      }
    },
    [baseId, queryClient]
  );

  const curdHooks = useBaseNodeCrud({
    onDuplicateSuccess: onDuplicateSuccessProp ?? duplicateSuccessCallback,
    onDeleteSuccess: onDeleteSuccessProp ?? deleteSuccessCallback,
    onCreateSuccess: onCreateSuccessProp ?? createSuccefulyCallback,
    onUpdateSuccess: onUpdateSuccessProp ?? updateSuccefulyCallback,
  });

  const mergedProps: IBaseNodeMoreProps = {
    ...rest,
    resourceType,
    resourceId,
    onMakeTemplate: showMakeTemplate
      ? () => {
          props.setOpen?.(false);
          setMakeTemplateOpen(true);
        }
      : undefined,
    onDelete:
      onDelete ??
      (async (permanent, onProgress) => {
        const node = getNode(treeItems, resourceId);
        if (!node) return;
        await curdHooks.deleteNode(node.id, permanent, onProgress);
      }),
    onDuplicate:
      onDuplicate ??
      (async (ro) => {
        const node = getNode(treeItems, resourceId);
        if (!node) return;
        await curdHooks.duplicateNode(node.id, ro ?? {});
      }),
  };

  const operation = (() => {
    switch (resourceType) {
      case BaseNodeResourceType.Table:
        return (
          <TableOperation {...mergedProps} onRecordClick={onRecordClick}>
            {children}
          </TableOperation>
        );
      case BaseNodeResourceType.Dashboard:
        return <DashboardOperation {...mergedProps}>{children}</DashboardOperation>;
      case BaseNodeResourceType.Workflow:
        return <WorkflowOperation {...mergedProps}>{children}</WorkflowOperation>;
      case BaseNodeResourceType.Routine:
        return <RoutineOperation {...mergedProps}>{children}</RoutineOperation>;
      case BaseNodeResourceType.App:
        return <AppOperation {...mergedProps}>{children}</AppOperation>;
      case BaseNodeResourceType.Folder:
        return <FolderOperation {...mergedProps}>{children}</FolderOperation>;
      default:
        return null;
    }
  })();

  return (
    <>
      {operation}
      {/* Outside the menu, which unmounts its content as it closes. */}
      {canMakeTemplate &&
        base &&
        templateProjectHost?.renderMakeTemplate({
          base,
          nodeId: getNode(treeItems, resourceId)?.id,
          open: makeTemplateOpen,
          onOpenChange: setMakeTemplateOpen,
        })}
    </>
  );
};
