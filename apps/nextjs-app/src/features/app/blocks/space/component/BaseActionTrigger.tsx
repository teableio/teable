import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { HttpError } from '@teable/core';
import {
  Info,
  Copy,
  LayoutGrid,
  Download,
  Export,
  Loader2,
  Lock,
  Pencil,
  Settings,
  Share2,
  Trash2,
  ArrowRight,
  UserPlus,
} from '@teable/icons';
import {
  BASE_RUNTIME_NEXT,
  BaseNodeResourceType,
  BillingProductLevel,
  cancelBaseDataDbMoveJob,
  exportBaseStream,
  getBaseDataDbMoveJob,
  getBaseNodeTree,
  getSpaceList,
  moveBase,
  moveBaseCheck,
  retryBaseDataDbMoveJob,
  UsageFeatureLimit,
} from '@teable/openapi';
import type {
  IBaseDataDbMoveJobStatusVo,
  ICrossSpaceAffectedField,
  IExportBaseProgressEvent,
  IGetBaseVo,
  IMoveBaseCheckVo,
  IMoveBaseDataDbCheck,
} from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { useTheme } from '@teable/ui-lib';
import { ConfirmDialog } from '@teable/ui-lib/base';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Switch,
} from '@teable/ui-lib/shadcn';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import { Blocks, LayoutTemplate, Recycle, Send } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import React from 'react';
import { useUpgradeAction } from '@/features/app/components/billing/UpgradeWrapper';
import { BaseInviteDialog } from '@/features/app/components/collaborator/share/ShareBaseDialog';
import {
  TemplateHostContext,
  useTemplateProjectDeleteNotice,
  useTemplateProjectInfo,
} from '@/features/app/components/space/template/host-context';
import { usePublicFileEnabled } from '@/features/app/hooks/usePublicFileEnabled';
import { getBaseDisplayName } from '@/features/app/utils/base-name';
import {
  exportFailureToastId,
  translateTransferError,
  translateTransferMessages,
} from '@/features/app/utils/base-transfer-message';
import { downloadUrlWithFileName } from '@/features/app/utils/download-url';
import { BaseShareDialog } from '../../base/base-side-bar/BaseShareDialog';
import { useDuplicateBaseStore } from '../../base/duplicate/useDuplicateBaseStore';
import { PublishBaseDialog } from '../../table/table-header/publish-base/PublishBaseDialog';
import { EditableSpaceSelect } from './EditableSpaceSelect';

const EXPORT_PHASE_I18N_MAP: Record<string, string> = {
  preparing: 'space:export.phase.preparing',
  exporting_archive: 'space:export.phase.exportingArchive',
  exporting_structure: 'space:export.phase.exportingStructure',
  exporting_attachments: 'space:export.phase.exportingAttachments',
  exporting_attachment_metadata: 'space:export.phase.exportingAttachmentMetadata',
  exporting_table_data: 'space:export.phase.exportingTableData',
  table_data_started: 'space:export.phase.tableDataStarted',
  table_data_progress: 'space:export.phase.tableDataProgress',
  table_data_done: 'space:export.phase.tableDataDone',
  exporting_extra_files: 'space:export.phase.exportingExtraFiles',
  exporting_app_files: 'space:export.phase.exportingAppFiles',
  uploading_archive: 'space:export.phase.uploadingArchive',
  generating_download_url: 'space:export.phase.generatingDownloadUrl',
  done: 'space:export.phase.done',
};

interface IBaseActionTrigger {
  base: IGetBaseVo;
  showRename: boolean;
  showDelete: boolean;
  showDuplicate: boolean;
  showExport: boolean;
  showMove: boolean;
  showShare?: boolean;
  showInvite?: boolean;
  showAuthorityMatrix?: boolean;
  showDesign?: boolean;
  showTrash?: boolean;
  showTemplate?: boolean;
  showPublish?: boolean;
  /** Where the shell has a page for publishing (the chat-first shell's tab): opened instead of the dialog. */
  onOpenPublish?: () => void;
  onRename?: () => void;
  onDelete?: (permanent?: boolean) => void;
  align?: 'center' | 'end' | 'start';
}

const PageLinkItem = ({
  href,
  icon,
  label,
}: {
  href: string;
  icon: React.ReactNode;
  label: string;
}) => (
  <DropdownMenuItem asChild>
    <Link href={href}>
      {icon}
      {label}
    </Link>
  </DropdownMenuItem>
);

const AuthorityMatrixItem = ({ base }: { base: IGetBaseVo }) => {
  const { t } = useTranslation('common');
  const { badge, needsUpgrade, handleUpgradeClick } = useUpgradeAction({
    spaceId: base.spaceId,
    targetBillingLevel: BillingProductLevel.Business,
    feature: UsageFeatureLimit.AdvancedPermissionsEnable,
  });
  const icon = <Lock className="me-2" />;
  const label = t('noun.authorityMatrix');

  if (!needsUpgrade) {
    return <PageLinkItem href={`/base/${base.id}/authority-matrix`} icon={icon} label={label} />;
  }
  return (
    <DropdownMenuItem onClick={handleUpgradeClick}>
      {icon}
      {label}
      <span className="pointer-events-none ms-auto flex items-center ps-2">{badge}</span>
    </DropdownMenuItem>
  );
};

/**
 * The project's way into the template centre. Where templates are made in template projects,
 * a project in use gets "Make a template", unless it was published before and still has a
 * listing to look after; a template project submits itself; a trial copy offers neither.
 */
const TemplateEntryItem = ({
  baseId,
  onPublish,
  onMakeTemplate,
}: {
  baseId: string;
  onPublish: () => void;
  onMakeTemplate: () => void;
}) => {
  const { t } = useTranslation(['common', 'space']);
  const { project } = React.useContext(TemplateHostContext);
  const info = useTemplateProjectInfo(baseId);
  if (project && (!info || info.isTrialCopy)) return null;
  if (project && info && !info.isTemplateProject && !info.hasListing) {
    return (
      <DropdownMenuItem onClick={onMakeTemplate}>
        <LayoutTemplate className="me-2 size-4" />
        {t('space:templateProject.make')}
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuItem onClick={onPublish}>
      <Send className="me-2 size-4" />
      {project ? t('space:publishBase.submit') : t('space:publishBase.publishToCommunity')}
    </DropdownMenuItem>
  );
};

/** Trashing a project unpublishes its apps: the delete confirmation says how many go offline. */
const usePublishedAppCount = (baseId: string, enabled: boolean) => {
  const { data } = useQuery({
    queryKey: ReactQueryKeys.baseNodeTree(baseId),
    queryFn: () => getBaseNodeTree(baseId).then((res) => res.data),
    enabled,
  });
  return (data?.nodes ?? []).filter(
    (node) => node.resourceType === BaseNodeResourceType.App && node.resourceMeta.publicUrl
  ).length;
};

/**
 * The menu a project gets: a teable-next project keeps its tables, code, sharing and access in
 * teable-next, so renaming, duplicating, moving and deleting it apply here.
 */
const forProject = <T extends IBaseActionTrigger>(props: T): T =>
  props.base.runtime === BASE_RUNTIME_NEXT
    ? {
        ...props,
        showExport: false,
        showShare: false,
        showInvite: false,
        showAuthorityMatrix: false,
        showDesign: false,
        showTrash: false,
        showTemplate: false,
        showPublish: false,
      }
    : props;

export const BaseActionTrigger: React.FC<React.PropsWithChildren<IBaseActionTrigger>> = (props) => {
  const {
    base,
    children,
    showRename,
    showDelete,
    showDuplicate,
    showExport,
    showMove,
    showShare,
    showInvite,
    showAuthorityMatrix,
    showDesign,
    showTrash,
    showTemplate,
    showPublish,
    onOpenPublish,
    onDelete,
    onRename,
    align = 'end',
  } = forProject(props);
  const { t } = useTranslation(['common', 'space', 'sdk']);
  const { resolvedTheme } = useTheme();
  const router = useRouter();
  const isDark = resolvedTheme === 'dark';
  const [deleteConfirm, setDeleteConfirm] = React.useState(false);
  const [publishOpen, setPublishOpen] = React.useState(false);
  const [makeTemplateOpen, setMakeTemplateOpen] = React.useState(false);
  const { project: templateProjectHost } = React.useContext(TemplateHostContext);
  const deleteNotice = useTemplateProjectDeleteNotice(base.id, deleteConfirm);
  const publishedAppCount = usePublishedAppCount(base.id, deleteConfirm);
  const publicFileEnabled = usePublicFileEnabled();
  const [shareOpen, setShareOpen] = React.useState(false);
  const [inviteOpen, setInviteOpen] = React.useState(false);
  const [exportConfirm, setExportConfirm] = React.useState(false);
  const [exportState, setExportState] = React.useState<'idle' | 'loading' | 'done'>('idle');
  const [exportDownloadUrl, setExportDownloadUrl] = React.useState<string | null>(null);
  const [exportDownloadFileName, setExportDownloadFileName] = React.useState<string | null>(null);
  const [exportWarning, setExportWarning] = React.useState<string>();
  const [exportProgressMessage, setExportProgressMessage] = React.useState<string | null>(null);
  const [exportProgress, setExportProgress] = React.useState<IExportBaseProgressEvent | null>(null);
  const [showSlowTip, setShowSlowTip] = React.useState(false);
  const [moveConfirm, setMoveConfirm] = React.useState(false);
  const [spaceId, setSpaceId] = React.useState<string | null>(null);
  const [includeData, setIncludeData] = React.useState(true);
  const slowTipTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const exportAbortControllerRef = React.useRef<AbortController | null>(null);
  const notifiedExportError = React.useRef<string | undefined>(undefined);
  const baseStore = useDuplicateBaseStore();
  const queryClient = useQueryClient();
  // t() receives runtime keys for stream phases, so keep the cast local to this component.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tAny = t as (key: string, options?: Record<string, any>) => string;

  // Only the move flow names the target space; the move dialog's select loads the same list.
  const { data: spaceList } = useQuery({
    queryKey: ReactQueryKeys.spaceList(),
    queryFn: () => getSpaceList().then((data) => data.data),
    enabled: moveConfirm,
  });

  const [crossSpaceConfirm, setCrossSpaceConfirm] = React.useState<{
    open: boolean;
    affectedFields: ICrossSpaceAffectedField[];
    dataDb?: IMoveBaseDataDbCheck;
  }>({ open: false, affectedFields: [] });
  const [moveJobId, setMoveJobId] = React.useState<string | null>(null);
  const [moveJobStatus, setMoveJobStatus] = React.useState<IBaseDataDbMoveJobStatusVo | null>(null);

  // Group by destination table (baseId + tableId). Move-base may include
  // incoming refs from other bases, so we surface baseName as part of the
  // group header to keep cross-base context visible.
  const crossSpaceGrouped = React.useMemo(() => {
    if (!crossSpaceConfirm.affectedFields.length) return null;
    const groups = new Map<
      string,
      { baseName: string; tableName: string; fields: ICrossSpaceAffectedField[] }
    >();
    for (const f of crossSpaceConfirm.affectedFields) {
      const key = `${f.baseId}:${f.tableId}`;
      const existing = groups.get(key);
      if (existing) {
        existing.fields.push(f);
      } else {
        groups.set(key, { baseName: f.baseName, tableName: f.tableName, fields: [f] });
      }
    }
    return Array.from(groups.entries()).map(([key, value]) => ({ key, ...value }));
  }, [crossSpaceConfirm.affectedFields]);

  const finishMoveSuccess = React.useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ReactQueryKeys.baseList(spaceId!) });
    queryClient.invalidateQueries({ queryKey: ReactQueryKeys.baseList(base.spaceId) });
    queryClient.invalidateQueries({ queryKey: ReactQueryKeys.baseAll() });
    queryClient.invalidateQueries({ queryKey: ReactQueryKeys.base(base.id) });
    setCrossSpaceConfirm({ open: false, affectedFields: [] });
    setMoveJobId(null);
    setMoveJobStatus(null);
    const newSpace = spaceList?.find((space) => space.id === spaceId)?.name;
    toast.success(t('space:tip.moveBaseSuccessTitle'), {
      description: t('space:tip.moveBaseSuccessDescription', {
        baseName: getBaseDisplayName(base.name, t),
        spaceName: newSpace,
      }),
    });
  }, [base.id, base.name, base.spaceId, queryClient, spaceId, spaceList, t]);

  const { mutate: moveBaseFn, isPending: moveBaseLoading } = useMutation({
    mutationFn: ({ baseId }: { baseId: string }) =>
      moveBase(baseId, spaceId!).then((res) => res.data),
    onSuccess: (data) => {
      if (data?.jobId) {
        setCrossSpaceConfirm({ open: false, affectedFields: [] });
        setMoveJobId(data.jobId);
        return;
      }
      finishMoveSuccess();
    },
  });

  const { mutate: checkMoveFn, isPending: checkMoveLoading } = useMutation({
    mutationFn: ({ baseId }: { baseId: string }) =>
      moveBaseCheck(baseId, spaceId!).then((res) => res.data as IMoveBaseCheckVo),
    onSuccess: (data, { baseId }) => {
      const needsConfirm =
        data.affectedFields.length > 0 || Boolean(data.dataDb?.requiresPhysicalMove);
      if (needsConfirm) {
        setMoveConfirm(false);
        setCrossSpaceConfirm({
          open: true,
          affectedFields: data.affectedFields,
          dataDb: data.dataDb,
        });
      } else {
        setMoveConfirm(false);
        moveBaseFn({ baseId });
      }
    },
  });

  const { data: polledMoveJob } = useQuery({
    queryKey: ['base-data-db-move-job', base.id, moveJobId],
    queryFn: () => getBaseDataDbMoveJob(base.id, moveJobId!).then((res) => res.data),
    enabled: Boolean(moveJobId),
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      if (state === 'succeeded' || state === 'failed' || state === 'cancelled') {
        return false;
      }
      return 1500;
    },
  });

  React.useEffect(() => {
    if (!polledMoveJob) return;
    setMoveJobStatus(polledMoveJob);
    if (polledMoveJob.state === 'succeeded') {
      finishMoveSuccess();
    }
  }, [finishMoveSuccess, polledMoveJob]);

  const { mutate: cancelMoveJobFn, isPending: cancelMoveJobLoading } = useMutation({
    mutationFn: () => cancelBaseDataDbMoveJob(base.id, moveJobId!),
    onSuccess: (res) => {
      setMoveJobStatus(res.data);
      setMoveJobId(null);
    },
  });

  const { mutate: retryMoveJobFn, isPending: retryMoveJobLoading } = useMutation({
    mutationFn: () => retryBaseDataDbMoveJob(base.id, moveJobId!),
    onSuccess: (res) => {
      setMoveJobStatus(res.data);
      setMoveJobId(res.data.id);
    },
  });
  const abortExport = React.useCallback(() => {
    exportAbortControllerRef.current?.abort();
    exportAbortControllerRef.current = null;
    if (slowTipTimerRef.current) {
      clearTimeout(slowTipTimerRef.current);
      slowTipTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => abortExport, [abortExport]);

  React.useEffect(() => {
    const handleRouteChangeStart = (url: string) => {
      if (url.split('#')[0] === router.asPath.split('#')[0]) return;
      abortExport();
      setExportState('idle');
      setExportConfirm(false);
    };
    router.events.on('routeChangeStart', handleRouteChangeStart);
    return () => router.events.off('routeChangeStart', handleRouteChangeStart);
  }, [abortExport, router.asPath, router.events]);

  React.useEffect(() => {
    if (!exportConfirm && !exportAbortControllerRef.current) {
      setIncludeData(true);
      setExportState('idle');
      setExportDownloadUrl(null);
      setExportDownloadFileName(null);
      setExportWarning(undefined);
      setExportProgressMessage(null);
      setExportProgress(null);
      setShowSlowTip(false);
      if (slowTipTimerRef.current) {
        clearTimeout(slowTipTimerRef.current);
        slowTipTimerRef.current = null;
      }
    }
  }, [exportConfirm]);

  React.useEffect(() => {
    if (exportState !== 'loading') return;

    const handleExportComplete = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        downloadUrl: string;
        fileName: string;
        warning?: string;
        errorMessage?: string;
        baseId?: string;
        baseName: string;
        isSuccess: boolean;
      };
      // The server names the base in the notification with the same placeholder the UI
      // shows for an unnamed base, so the name comparison only serves notifications that
      // predate the baseId in the payload.
      const isThisBase = detail.baseId
        ? detail.baseId === base.id
        : detail.baseName === getBaseDisplayName(base.name, t);
      if (isThisBase) {
        // Escape closes the dialog but the stream still receives the terminal event.
        if (!detail.isSuccess) notifiedExportError.current = detail.errorMessage;
        if (!exportConfirm) return;
        if (slowTipTimerRef.current) {
          clearTimeout(slowTipTimerRef.current);
          slowTipTimerRef.current = null;
        }
        if (detail.isSuccess && detail.downloadUrl) {
          e.preventDefault(); // Handled by dialog, skip toast
          setExportDownloadUrl(detail.downloadUrl);
          setExportDownloadFileName(detail.fileName);
          setExportWarning(detail.warning);
          setExportState('done');
        } else {
          // Export failed — close dialog, let toast show the error
          setExportConfirm(false);
        }
      }
    };

    window.addEventListener('export-base-complete', handleExportComplete);
    return () => window.removeEventListener('export-base-complete', handleExportComplete);
  }, [exportConfirm, exportState, base.id, base.name, t]);

  const translateExportPhase = React.useCallback(
    (phase: string, detail?: string, event?: IExportBaseProgressEvent) => {
      const i18nKey = EXPORT_PHASE_I18N_MAP[phase];
      if (!i18nKey) return detail ?? phase;
      return tAny(i18nKey, {
        detail,
        tableName: event?.tableName ?? detail,
        tableIndex: event?.tableIndex,
        totalTables: event?.totalTables,
        processedRows: event?.processedRows,
        batchProcessedRows: event?.batchProcessedRows,
        currentBatch: event?.currentBatch,
      });
    },
    [tAny]
  );

  // The menu's groups, by what they act on: the project itself, who can reach it, its data and
  // pages, and deleting it. A separator falls only between groups that show an item.
  const groupShown = {
    edit: Boolean(showRename || showDuplicate || showMove),
    access: Boolean(showShare || showInvite || showAuthorityMatrix),
    data: Boolean(showExport || showDesign || showTrash),
    template: Boolean(showPublish || showTemplate),
    danger: Boolean(showDelete),
  };
  if (!Object.values(groupShown).some(Boolean)) {
    return null;
  }

  const handleDelete = (permanent?: boolean) => {
    if (onDelete) {
      onDelete(permanent);
    }
    setDeleteConfirm(false);
  };

  const showExportError = (error: unknown) => {
    if (
      error instanceof HttpError &&
      error.data &&
      typeof error.data === 'object' &&
      'domainCode' in error.data
    ) {
      if (error.status === 400 && error.data.domainCode === 'base.library_transfer_invalid') {
        const reason = translateTransferError(error.data, t) ?? error.message;
        // Keep the notification with the project name and its mark-as-read action.
        if (notifiedExportError.current === reason) return;
        toast.error(reason, {
          id: exportFailureToastId(base.id, reason),
          // Sonner merges options on ID reuse. A retry must not acknowledge an earlier failure.
          onDismiss: undefined,
          classNames: { title: '!whitespace-pre-line' },
        });
        return;
      }
      if (error.status === 429 && error.data.domainCode === 'base.export_busy') {
        toast.error(t('space:tip.exportBusy'));
        return;
      }
    }
    toast.error(t('notification.exportBase.failedText'));
  };

  const handleStartExport = async () => {
    if (exportAbortControllerRef.current) return;
    const controller = new AbortController();
    notifiedExportError.current = undefined;
    exportAbortControllerRef.current = controller;
    setExportState('loading');
    setShowSlowTip(false);
    setExportProgressMessage(translateExportPhase('preparing'));
    setExportProgress(null);
    slowTipTimerRef.current = setTimeout(() => {
      if (!controller.signal.aborted) setShowSlowTip(true);
    }, 10000);
    try {
      const result = await exportBaseStream(
        base.id,
        { includeData, signal: controller.signal },
        (phase, detail, event) => {
          if (controller.signal.aborted) return;
          setExportProgress(event ?? null);
          setExportProgressMessage(translateExportPhase(phase, detail, event));
        }
      );
      if (controller.signal.aborted) return;
      setExportDownloadUrl(result.data.previewUrl);
      setExportDownloadFileName(result.data.fileName);
      setExportWarning(
        translateTransferMessages(result.data.warningI18n, t) ?? result.data.warning
      );
      setExportState('done');
    } catch (error) {
      if (controller.signal.aborted) return;
      setExportState('idle');
      setExportProgressMessage(null);
      setExportProgress(null);
      showExportError(error);
    } finally {
      if (exportAbortControllerRef.current === controller) {
        exportAbortControllerRef.current = null;
        if (slowTipTimerRef.current) {
          clearTimeout(slowTipTimerRef.current);
          slowTipTimerRef.current = null;
        }
      }
    }
  };

  const moveBaseContent = (
    <div className="flex flex-col justify-start gap-2">
      <span className="text-sm text-gray-400">{t('space:baseModal.chooseSpace')}</span>
      <EditableSpaceSelect
        spaceId={base.spaceId}
        value={spaceId}
        onChange={(spaceId) => {
          setSpaceId(spaceId);
        }}
      />
    </div>
  );

  const allGroups: { key: keyof typeof groupShown; items: React.ReactNode }[] = [
    {
      key: 'edit',
      items: (
        <>
          {showRename && (
            <DropdownMenuItem onClick={onRename}>
              <Pencil className="me-2" />
              {t('actions.rename')}
            </DropdownMenuItem>
          )}
          {showDuplicate && (
            <DropdownMenuItem onClick={() => baseStore.openModal(base)}>
              <Copy className="me-2" />
              {t('actions.duplicate')}
            </DropdownMenuItem>
          )}
          {showMove && (
            <DropdownMenuItem onClick={() => setMoveConfirm(true)}>
              <ArrowRight className="me-2 size-4" />
              {t('actions.move')}
            </DropdownMenuItem>
          )}
        </>
      ),
    },
    {
      key: 'access',
      items: (
        <>
          {showShare && (
            <DropdownMenuItem onClick={() => setShareOpen(true)}>
              <Share2 className="me-2" />
              {t('actions.share')}
            </DropdownMenuItem>
          )}
          {showInvite && (
            <DropdownMenuItem onClick={() => setInviteOpen(true)}>
              <UserPlus className="me-2" />
              {t('space:action.invite')}
            </DropdownMenuItem>
          )}
          {showAuthorityMatrix && <AuthorityMatrixItem base={base} />}
        </>
      ),
    },
    {
      key: 'data',
      items: (
        <>
          {showExport && (
            <DropdownMenuItem onClick={() => setExportConfirm(true)}>
              <Export className="me-2 size-4" />
              {t('actions.export')}
            </DropdownMenuItem>
          )}
          {showDesign && (
            <PageLinkItem
              href={`/base/${base.id}/design`}
              icon={<Settings className="me-2" />}
              label={t('noun.design')}
            />
          )}
          {showTrash && (
            <PageLinkItem
              href={`/base/${base.id}/trash`}
              icon={<Recycle className="me-2 size-4" />}
              label={t('noun.trash')}
            />
          )}
        </>
      ),
    },
    {
      key: 'template',
      items: (
        <>
          {showPublish && (
            <TemplateEntryItem
              baseId={base.id}
              onPublish={() => (onOpenPublish ? onOpenPublish() : setPublishOpen(true))}
              onMakeTemplate={() => setMakeTemplateOpen(true)}
            />
          )}
          {showTemplate && (
            <PageLinkItem
              href={`/base/${base.id}/template`}
              icon={<Blocks className="me-2 size-4" />}
              label={t('noun.installedTemplates')}
            />
          )}
        </>
      ),
    },
    {
      key: 'danger',
      items: showDelete && (
        <DropdownMenuItem className="text-destructive" onClick={() => setDeleteConfirm(true)}>
          <Trash2 className="me-2" />
          {t('sdk:permission.actionDescription.baseDelete')}
        </DropdownMenuItem>
      ),
    },
  ];
  const menuGroups = allGroups.filter((group) => groupShown[group.key]);

  return (
    <>
      <DropdownMenu modal>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent
          align={align}
          className="min-w-[160px]"
          onClick={(e) => e.stopPropagation()}
        >
          {menuGroups.map((group, index) => (
            <React.Fragment key={group.key}>
              {index > 0 && <DropdownMenuSeparator />}
              {group.items}
            </React.Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmDialog
        open={deleteConfirm}
        onOpenChange={setDeleteConfirm}
        title={t('base.deleteTip', { name: getBaseDisplayName(base.name, t) })}
        onCancel={() => setDeleteConfirm(false)}
        content={
          <>
            <div className="space-y-2 text-sm">
              {deleteNotice?.lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
              {publishedAppCount > 0 && (
                <p>{t('common:trash.publishedAppsOffline', { total: publishedAppCount })}</p>
              )}
              {publicFileEnabled && <p>{t('common:trash.publicLinksOffAll')}</p>}
              <p>{t('common:trash.description')}</p>
            </div>
            <DialogFooter>
              <Button size={'sm'} variant={'ghost'} onClick={() => setDeleteConfirm(false)}>
                {t('common:actions.cancel')}
              </Button>
              <Button size={'sm'} onClick={() => handleDelete()}>
                {deleteNotice?.confirmLabel ?? t('common:trash.addToTrash')}
              </Button>
            </DialogFooter>
          </>
        }
      />

      <Dialog open={exportConfirm} onOpenChange={setExportConfirm}>
        <DialogContent
          onPointerDownOutside={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.preventDefault()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          closeable
        >
          <DialogHeader className="overflow-hidden">
            <DialogTitle className="flex min-w-0 items-center gap-2 pe-6">
              <span className="shrink-0">{t('space:tip.exportTitle')}</span>
              <LayoutGrid className="size-5 shrink-0" />
              <span className="truncate">{getBaseDisplayName(base.name, t)}</span>
            </DialogTitle>
          </DialogHeader>

          {exportState === 'done' ? (
            <div className="flex flex-col items-center py-4">
              <Image
                src={isDark ? '/images/savefile-dark.png' : '/images/savefile-light.png'}
                alt=""
                width={200}
                height={200}
              />
              <p className="mt-4 text-center text-base font-medium">
                {t('common:notification.exportBase.successText')}
              </p>
              <p className="mt-2 text-center text-sm text-muted-foreground">
                {t('space:tip.exportReadyDescription', { importHint: t('space:tip.exportTips2') })}
              </p>
              {exportWarning && (
                <p
                  role="status"
                  className="mt-2 max-h-36 w-full overflow-auto whitespace-pre-line break-words text-sm text-warning"
                >
                  {exportWarning}
                </p>
              )}
              <a
                href={exportDownloadUrl || ''}
                download={exportDownloadFileName || undefined}
                className="mt-4"
                onClick={(event) => {
                  if (!exportDownloadUrl || !exportDownloadFileName) return;
                  event.preventDefault();
                  void downloadUrlWithFileName(exportDownloadUrl, exportDownloadFileName);
                }}
              >
                <Button size="sm" className="gap-1">
                  <Download className="size-4" />
                  {t('actions.download')}
                </Button>
              </a>
            </div>
          ) : (
            <>
              <div className="space-y-4 text-sm">
                <div className="space-y-2 text-wrap">
                  <p>{t('space:tip.exportDescription')}</p>
                  <p>{t('space:tip.exportTips2')}</p>
                  <p className="text-amber-600 dark:text-amber-500">
                    {t('space:tip.exportNavigationWarning')}
                  </p>
                  <p className="text-amber-600 dark:text-amber-500">
                    {t('space:tip.exportSecretsWarning')}
                  </p>
                  <div className="flex items-center gap-2 rounded-md border bg-muted px-3 py-2.5 text-sm text-muted-foreground">
                    <Info className="size-4 shrink-0" />
                    <span>{t('space:tip.exportTips3')}</span>
                  </div>
                </div>

                <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                  <div className="space-y-1">
                    <p className="text-sm font-medium">{t('space:tip.exportIncludeDataLabel')}</p>
                    <p className="text-xs text-muted-foreground">
                      {t('space:tip.exportIncludeDataDescription')}
                    </p>
                  </div>
                  <Switch
                    checked={includeData}
                    onCheckedChange={setIncludeData}
                    disabled={exportState === 'loading'}
                  />
                </div>
                {showSlowTip && (
                  <p className="text-sm text-amber-600 dark:text-amber-500">
                    {t('space:tip.exportSlowTip')}
                  </p>
                )}
                {exportState === 'loading' && exportProgressMessage && (
                  <div className="rounded-md border bg-muted/50 px-3 py-2 text-sm">
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      <span>{exportProgressMessage}</span>
                    </div>
                    {exportProgress?.processedRows != null && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {tAny('space:export.phase.rowsProgress', {
                          count: exportProgress.processedRows,
                        })}
                      </p>
                    )}
                  </div>
                )}
              </div>
              <DialogFooter>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setExportConfirm(false)}
                  disabled={exportState === 'loading'}
                >
                  {t('actions.cancel')}
                </Button>
                <Button size="sm" onClick={handleStartExport} disabled={exportState === 'loading'}>
                  {exportState === 'loading' && <Loader2 className="size-4 animate-spin" />}
                  {t('space:tip.exportStartButton')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={moveConfirm}
        onOpenChange={setMoveConfirm}
        content={moveBaseContent}
        title={t('space:baseModal.moveBaseToAnotherSpace', {
          baseName: getBaseDisplayName(base.name, t),
        })}
        cancelText={t('actions.cancel')}
        confirmText={t('actions.confirm')}
        onCancel={() => setMoveConfirm(false)}
        confirmLoading={checkMoveLoading || moveBaseLoading}
        onConfirm={() => {
          if (base.id && spaceId) {
            checkMoveFn({ baseId: base.id });
          }
        }}
      />

      <ConfirmDialog
        open={crossSpaceConfirm.open}
        onOpenChange={(open) => !open && setCrossSpaceConfirm({ open: false, affectedFields: [] })}
        title={
          crossSpaceConfirm.dataDb?.requiresPhysicalMove
            ? t('space:tip.moveBaseCrossDataDbTitle')
            : t('space:tip.moveBaseCrossSpaceTitle')
        }
        cancelText={t('actions.cancel')}
        confirmText={t('actions.confirm')}
        onCancel={() => setCrossSpaceConfirm({ open: false, affectedFields: [] })}
        confirmLoading={moveBaseLoading}
        onConfirm={() => {
          if (base.id && spaceId) {
            moveBaseFn({ baseId: base.id });
          }
        }}
        content={
          <div className="flex flex-col gap-3 text-sm">
            {crossSpaceConfirm.dataDb?.requiresPhysicalMove && (
              <div className="rounded-md border border-blue-300 bg-blue-50 px-3 py-2 text-xs text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-200">
                {t('space:tip.moveBaseCrossDataDbWarning')}
              </div>
            )}
            {crossSpaceConfirm.affectedFields.length > 0 && (
              <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                {t('space:tip.moveBaseCrossSpaceDataLossWarning')}
              </div>
            )}
            {crossSpaceGrouped && (
              <div className="overflow-hidden rounded-md border bg-muted/30">
                <Accordion type="multiple" className="max-h-64 overflow-y-auto">
                  {crossSpaceGrouped.map((group) => (
                    <AccordionItem key={group.key} value={group.key} className="border-b-0">
                      <AccordionTrigger
                        aria-label={t('space:crossSpace.affectedTableSuffix', {
                          count: group.fields.length,
                        })}
                        className="px-3 py-2 text-xs font-normal transition-colors data-[state=open]:bg-muted/70 hover:bg-muted/60 hover:no-underline"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-start">
                          <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground/70" />
                          <span className="truncate font-medium text-foreground">
                            {group.baseName}
                          </span>
                          <span className="shrink-0 text-muted-foreground/40">/</span>
                          <span className="truncate text-muted-foreground">{group.tableName}</span>
                          <span className="ms-1 shrink-0 rounded bg-muted-foreground/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none text-muted-foreground">
                            {group.fields.length}
                          </span>
                        </span>
                      </AccordionTrigger>
                      <AccordionContent innerClassName="px-3 pb-2.5 pt-0">
                        <div className="flex flex-wrap gap-1 ps-[1.375rem]">
                          {group.fields.map((f) => (
                            <span
                              key={f.fieldId}
                              className="inline-flex items-center rounded border bg-background/80 px-1.5 py-0.5 text-xs text-foreground/85"
                            >
                              {f.fieldName}
                            </span>
                          ))}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  ))}
                </Accordion>
              </div>
            )}
          </div>
        }
      />

      <Dialog
        open={Boolean(moveJobId)}
        onOpenChange={(open) => {
          if (!open && moveJobStatus?.state === 'failed') {
            setMoveJobId(null);
            setMoveJobStatus(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {moveJobStatus?.state === 'failed'
                ? t('space:tip.moveBaseFailedTitle')
                : t('space:tip.moveBaseProgressTitle')}
            </DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-2 text-sm">
            <div className="flex items-center gap-2">
              {moveJobStatus?.state !== 'failed' && moveJobStatus?.state !== 'succeeded' && (
                <Loader2 className="size-4 animate-spin" />
              )}
              <span>
                {t('space:tip.moveBaseProgressPhase', {
                  phase: moveJobStatus?.phase ?? moveJobStatus?.state ?? 'pending',
                })}
              </span>
            </div>
            <div className="text-muted-foreground">
              {t('space:tip.moveBaseProgressPercent', {
                percent: moveJobStatus?.progressPercent ?? 0,
              })}
            </div>
            {moveJobStatus?.state === 'failed' && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {t('space:tip.moveBaseFailedDescription', {
                  phase: moveJobStatus.phase ?? moveJobStatus.state,
                  error: moveJobStatus.lastError ?? 'Unknown error',
                })}
              </div>
            )}
          </div>
          <DialogFooter>
            {moveJobStatus?.cancelable && (
              <Button
                size="sm"
                variant="ghost"
                disabled={cancelMoveJobLoading}
                onClick={() => cancelMoveJobFn()}
              >
                {t('space:tip.moveBaseCancel')}
              </Button>
            )}
            {moveJobStatus?.state === 'failed' && (
              <Button size="sm" disabled={retryMoveJobLoading} onClick={() => retryMoveJobFn()}>
                {retryMoveJobLoading && <Loader2 className="size-4 animate-spin" />}
                {t('space:tip.moveBaseRetry')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <BaseShareDialog
        baseId={base.id}
        baseName={getBaseDisplayName(base.name, t)}
        isBaseShared={!!base.isShared}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />

      {showPublish && (
        <PublishBaseDialog
          base={base}
          open={publishOpen}
          onOpenChange={setPublishOpen}
          onClose={() => setPublishOpen(false)}
        />
      )}
      {showPublish &&
        templateProjectHost?.renderMakeTemplate({
          base,
          open: makeTemplateOpen,
          onOpenChange: setMakeTemplateOpen,
        })}

      {showInvite && (
        <BaseInviteDialog base={base} open={inviteOpen} onOpenChange={setInviteOpen} />
      )}
    </>
  );
};
