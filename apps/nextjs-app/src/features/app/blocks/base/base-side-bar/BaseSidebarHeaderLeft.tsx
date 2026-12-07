import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { hasPermission } from '@teable/core';
import { ChevronsLeft, ChevronDown, LayoutGrid, HelpCircle, Pencil, Share2 } from '@teable/icons';
import {
  CollaboratorType,
  getBaseList,
  getSharedBase,
  getSpaceById,
  type IBaseV2StatusVo,
  type IGetBaseVo,
  updateBase,
} from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { useBase, useContentDir } from '@teable/sdk/hooks';
import { useIsReadOnlyPreview } from '@teable/sdk/hooks/use-is-readonly-preview';
import {
  Badge,
  cn,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  Input,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  DropdownMenuSeparator,
} from '@teable/ui-lib';
import { ArrowLeft, LayoutTemplate, Send } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import { useContext, useRef, useState } from 'react';
import { TeableLogo } from '@/components/TeableLogo';
import { DataDbBadge } from '@/features/app/blocks/space/DataDbBadge';
import { Emoji } from '@/features/app/components/emoji/Emoji';
import {
  TemplateHostContext,
  useTemplateProjectInfo,
} from '@/features/app/components/space/template/host-context';
import { useIsCloud } from '@/features/app/hooks/useIsCloud';
import { getBaseDisplayName, getUntitledBaseName } from '@/features/app/utils/base-name';
import { tableConfig } from '@/features/i18n/table.config';
import { PublishBaseDialog } from '../../table/table-header/publish-base/PublishBaseDialog';
import { useSharedNodeIds } from './BaseNodeShareIndicator';
import { BaseShareDialog } from './BaseShareDialog';

const BaseDropdownMenu = ({
  children,
  showRename,
  onRename,
  backSpace,
  creditUsage,
  spaceId,
  collaboratorType,
  base,
  currentBaseId,
  baseName,
  isCanary,
  v2Status,
  isBaseShared,
  disabled,
}: {
  children: React.ReactNode;
  showRename: boolean;
  onRename: () => void;
  backSpace: () => void;
  spaceId: string;
  creditUsage?: React.ReactNode;
  collaboratorType?: CollaboratorType;
  base: IGetBaseVo;
  currentBaseId: string;
  baseName: string;
  isCanary?: boolean;
  v2Status?: IBaseV2StatusVo;
  isBaseShared: boolean;
  disabled?: boolean;
}) => {
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const contentDir = useContentDir();
  const isCloud = useIsCloud();
  const [open, setOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishMounted, setPublishMounted] = useState(false);
  const [makeTemplateOpen, setMakeTemplateOpen] = useState(false);
  const { project: templateProjectHost } = useContext(TemplateHostContext);
  const templateInfo = useTemplateProjectInfo(currentBaseId, showRename);
  // Where templates are made in template projects, a project in use is only extracted from:
  // it gets "Make a template", unless it was published before and still has a listing to
  // look after. A template project submits from its sidebar, a trial copy not at all.
  const templateEntry = !templateProjectHost
    ? 'publish'
    : !templateInfo || templateInfo.isTemplateProject || templateInfo.isTrialCopy
      ? null
      : templateInfo.hasListing
        ? 'publish'
        : 'make';
  const useV2 = v2Status?.useV2 ?? Boolean(isCanary);
  const versionLabel = useV2 ? 'v2' : 'v1';
  const versionTitle = v2Status?.reason
    ? `${versionLabel.toUpperCase()}: ${v2Status.reason}`
    : versionLabel.toUpperCase();

  const isSpaceCollaborator = collaboratorType === CollaboratorType.Space;
  const { data: spaceBases } = useQuery({
    queryKey: ReactQueryKeys.baseList(spaceId),
    queryFn: ({ queryKey }) => getBaseList({ spaceId: queryKey[1] }).then((res) => res.data),
    enabled: open && isSpaceCollaborator,
  });

  const { data: sharedBases } = useQuery({
    queryKey: ReactQueryKeys.getSharedBase(),
    queryFn: () => getSharedBase().then((res) => res.data),
    enabled: open && collaboratorType === CollaboratorType.Base,
  });

  const { data: space } = useQuery({
    queryKey: ReactQueryKeys.space(spaceId),
    queryFn: ({ queryKey }) => getSpaceById(queryKey[1]).then((res) => res.data),
    enabled: open && isSpaceCollaborator,
  });

  const bases = spaceBases || sharedBases;

  return (
    <>
      <DropdownMenu open={open} onOpenChange={disabled ? undefined : setOpen}>
        <DropdownMenuTrigger asChild disabled={disabled}>
          {children}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className="relative min-w-[260px]"
          align="start"
          alignOffset={0}
          sideOffset={4}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="absolute end-3 top-2.5 z-10 inline-flex h-5 items-center gap-1">
            <DataDbBadge
              dataDb={space?.dataDb}
              className="h-5 rounded-sm px-1.5 text-[10px] leading-none"
            />
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex h-5 items-center">
                    <Badge
                      variant="secondary"
                      className="h-5 rounded-sm bg-surface px-1.5 text-[10px] font-semibold uppercase leading-none text-muted-foreground"
                    >
                      {versionLabel}
                    </Badge>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{versionTitle}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </span>
          <DropdownMenuItem onClick={backSpace}>
            <div className="flex w-full cursor-pointer items-center gap-2 pe-10">
              <ArrowLeft className="size-4" />
              {t('common:actions.backToSpace')}
            </div>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {isCloud && collaboratorType && creditUsage && (
            <>
              <div className="px-2 py-1">{creditUsage}</div>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <div className="flex w-full cursor-pointer items-center gap-2">
                <LayoutGrid className="size-4" />
                {t('common:actions.switchBase')}
              </div>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[300px] w-56 overflow-y-auto">
              {bases?.map((base) => (
                <DropdownMenuItem
                  key={base.id}
                  className={cn('cursor-pointer', {
                    'bg-accent': base.id === currentBaseId,
                  })}
                  asChild
                >
                  <Link href={`/base/${base.id}`} className="flex items-center gap-2">
                    <span className="shrink-0">
                      {base.icon ? (
                        <Emoji emoji={base.icon} size="1rem" />
                      ) : (
                        <LayoutGrid className="size-4" />
                      )}
                    </span>
                    <span
                      dir={contentDir}
                      className="truncate"
                      title={getBaseDisplayName(base.name, t, base.runtime)}
                    >
                      {getBaseDisplayName(base.name, t, base.runtime)}
                    </span>
                  </Link>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {showRename && (
            <DropdownMenuItem onClick={onRename}>
              <div className="flex w-full cursor-pointer items-center gap-2">
                <Pencil className="size-4" />
                {t('actions.rename')}
              </div>
            </DropdownMenuItem>
          )}
          {showRename && (
            <DropdownMenuItem
              onClick={() => {
                setOpen(false);
                setShareOpen(true);
              }}
            >
              <div className="flex w-full cursor-pointer items-center gap-2">
                <Share2 className="size-4" />
                {t('common:actions.share')}
              </div>
            </DropdownMenuItem>
          )}
          {showRename && templateEntry === 'publish' && (
            <DropdownMenuItem
              onClick={() => {
                setOpen(false);
                setPublishMounted(true);
                setPublishOpen(true);
              }}
            >
              <div className="flex w-full cursor-pointer items-center gap-2">
                <Send className="size-4" />
                {t('space:publishBase.publishToCommunity')}
              </div>
            </DropdownMenuItem>
          )}
          {showRename && templateEntry === 'make' && (
            <DropdownMenuItem
              onClick={() => {
                setOpen(false);
                setMakeTemplateOpen(true);
              }}
            >
              <div className="flex w-full cursor-pointer items-center gap-2">
                <LayoutTemplate className="size-4" />
                {t('space:templateProject.make')}
              </div>
            </DropdownMenuItem>
          )}

          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            <Link
              href={t('help.mainLink')}
              title={t('help.title')}
              target="_blank"
              rel="noreferrer"
              className="flex w-full cursor-pointer items-center gap-2"
            >
              <HelpCircle className="size-4" />
              {t('help.title')}
            </Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <BaseShareDialog
        baseId={currentBaseId}
        baseName={baseName}
        isBaseShared={isBaseShared}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />
      {/* Kept outside the menu: Radix closes the menu on window blur (e.g. the cover file
          picker), which would unmount a dialog rendered inside it. Mounted on first use and
          keyed by base so its form state never carries over to another base */}
      {showRename && publishMounted && (
        <PublishBaseDialog
          key={currentBaseId}
          base={base}
          open={publishOpen}
          onOpenChange={setPublishOpen}
          onClose={() => setOpen(false)}
          closeOnSuccess={false}
        />
      )}
      {showRename &&
        templateProjectHost?.renderMakeTemplate({
          base,
          open: makeTemplateOpen,
          onOpenChange: setMakeTemplateOpen,
        })}
    </>
  );
};

export const BaseSidebarHeaderLeft = ({ creditUsage }: { creditUsage?: React.ReactNode }) => {
  const base = useBase();
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const contentDir = useContentDir();
  const router = useRouter();
  const [renaming, setRenaming] = useState<boolean>();
  // An unnamed base starts the rename input empty; the placeholder shows what it is called
  const [baseName, setBaseName] = useState<string>(base.name ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const isReadOnlyPreview = useIsReadOnlyPreview();
  const { isBaseShared } = useSharedNodeIds();
  const { project: templateProjectHost } = useContext(TemplateHostContext);
  const { mutateAsync: updateBaseMutator } = useMutation({
    mutationFn: updateBase,
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ReactQueryKeys.base(base.id),
      });
    },
  });

  const toggleRenameBase = async () => {
    if (baseName && baseName !== base.name) {
      await updateBaseMutator({
        baseId: base.id,
        updateBaseRo: { name: baseName },
      });
    }
    setTimeout(() => setRenaming(false), 200);
  };

  const onRename = () => {
    setRenaming(true);
    setTimeout(() => inputRef.current?.focus(), 200);
  };

  const hasUpdatePermission = !base.restrictedAuthority && hasPermission(base.role, 'base|update');

  const backSpace = () => {
    if (isReadOnlyPreview) {
      return;
    }
    if (base.collaboratorType === CollaboratorType.Base) {
      router.push({
        pathname: '/space/shared-base',
      });
    } else {
      router.push({
        pathname: '/space/[spaceId]',
        query: { spaceId: base.spaceId },
      });
    }
  };

  return (
    <div className="flex min-w-0 shrink grow items-center">
      <div
        className="relative me-1 size-6 shrink-0 cursor-pointer"
        onClick={backSpace}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            backSpace();
          }
        }}
        role="button"
        tabIndex={0}
      >
        <div
          className={cn('absolute top-0 size-6 transition-all group-hover/sidebar:opacity-0', {
            'group-hover/sidebar:opacity-100': isReadOnlyPreview,
          })}
        >
          {base.icon ? (
            <Emoji emoji={base.icon} size={'1.5rem'} />
          ) : (
            <TeableLogo className="size-6 text-black" />
          )}
        </div>
        <ChevronsLeft
          className={cn(
            'absolute top-0 size-6 opacity-0 transition-all group-hover/sidebar:opacity-100',
            {
              'group-hover/sidebar:opacity-0': isReadOnlyPreview,
            }
          )}
        />
      </div>
      <div className="flex shrink grow items-center gap-1 overflow-hidden">
        {renaming ? (
          <form
            className="w-full"
            onSubmit={(e) => {
              e.preventDefault();
              toggleRenameBase();
            }}
          >
            <Input
              ref={inputRef}
              className="flex-1 shrink"
              size="sm"
              value={baseName}
              placeholder={getUntitledBaseName(t)}
              onChange={(e) => setBaseName(e.target.value)}
              onBlur={toggleRenameBase}
            />
          </form>
        ) : (
          <BaseDropdownMenu
            backSpace={backSpace}
            showRename={hasUpdatePermission}
            onRename={onRename}
            spaceId={base.spaceId}
            creditUsage={creditUsage}
            collaboratorType={base.collaboratorType}
            base={base}
            currentBaseId={base.id}
            baseName={getBaseDisplayName(base.name, t)}
            isCanary={base.isCanary}
            v2Status={base.v2Status}
            isBaseShared={isBaseShared}
            disabled={isReadOnlyPreview}
          >
            <div
              className={cn(
                'flex h-7 max-w-full overflow-hidden px-2 py-1 hover:bg-accent hover:cursor-pointer rounded-md items-center gap-2 relative',
                {
                  'cursor-default': isReadOnlyPreview,
                }
              )}
            >
              <span
                dir={contentDir}
                className="min-w-0 shrink truncate text-sm"
                title={getBaseDisplayName(base.name, t)}
              >
                {getBaseDisplayName(base.name, t)}
              </span>
              {templateProjectHost?.renderTag(base.id)}
              {isBaseShared && <Share2 className="size-3.5 shrink-0 text-muted-foreground" />}
              {!isReadOnlyPreview && !isBaseShared && <ChevronDown className="size-4 shrink-0" />}
            </div>
          </BaseDropdownMenu>
        )}
      </div>
    </div>
  );
};
