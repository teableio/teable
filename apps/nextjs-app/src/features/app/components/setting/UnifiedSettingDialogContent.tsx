import { useQuery } from '@tanstack/react-query';
import { Role } from '@teable/core';
import { Code2, Link, Settings, User } from '@teable/icons';
import { getSpaceById } from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { useBase, useSession, useContentDir } from '@teable/sdk/hooks';
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerSafeArea,
  DrawerTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from '@teable/ui-lib/shadcn';
import { Check, Settings2, Users } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useTranslation } from 'next-i18next';
import type { ElementType, KeyboardEvent, ReactElement, ReactNode, SyntheticEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CollaboratorPage } from '@/features/app/blocks/space-setting/collaborator';
import { GeneralPage } from '@/features/app/blocks/space-setting/general';
import { SpaceSettingTab } from '@/features/app/blocks/space-setting/types';
import { Account } from '@/features/app/components/setting/Account';
import { DeveloperToolsSection } from '@/features/app/components/setting/developer-tools';
import { Integration } from '@/features/app/components/setting/integration/Integration';
import { OAuthAppSection } from '@/features/app/components/setting/oauth-app';
import { PersonalAccessTokenSection } from '@/features/app/components/setting/personal-access-token';
import { System } from '@/features/app/components/setting/System';
import { TeableSkillSection } from '@/features/app/components/setting/teable-skill';
import { PersonalSettingTab } from '@/features/app/components/setting/useSettingStore';
import { SpaceAvatar } from '@/features/app/components/space/SpaceAvatar';
import { UserAvatar } from '@/features/app/components/user/UserAvatar';
import { settingConfig } from '@/features/i18n/setting.config';
import { spaceConfig } from '@/features/i18n/space.config';
import { MobileSettingNavigationProvider } from './MobileSettingNavigation';

export type UnifiedSettingTab = string;

export interface IUnifiedSettingListItem {
  key: UnifiedSettingTab;
  name: string;
  Icon: ElementType;
  badge?: ReactNode;
  disabled?: boolean;
  content: ReactNode | ((ctx: IUnifiedSettingRenderContext) => ReactNode);
  contentClassName?: string;
  /** Tabs shown inside this item's page: opening one selects this item. */
  aliases?: UnifiedSettingTab[];
}

/** A tab inside the Developer tools page. */
export type IUnifiedSettingSubTab = Pick<IUnifiedSettingListItem, 'key' | 'name' | 'content'>;

export interface IUnifiedSettingRenderContext {
  /** The requested tab, which may be an alias of the item being rendered. */
  tab: UnifiedSettingTab;
  onTabChange: (tab: UnifiedSettingTab) => void;
  resolvedSpaceId?: string;
  showSidebar: boolean;
}

export interface IUnifiedSettingTriggerOverrides {
  badge?: ReactNode;
  disabled?: boolean;
  /**
   * The entry cannot open its page (e.g. it needs a plan upgrade): it never selects its
   * tab, and clicking it is left to the caller's click handler.
   */
  locked?: boolean;
}

const preventDefault = (event: SyntheticEvent) => event.preventDefault();

// A locked entry stays a tab in the list (keyboard and screen readers treat it like the
// others) but never selects itself. Radix selects a tab on mousedown, on focus and on
// Enter/Space, and skips that once our handler has called preventDefault; the key then
// becomes one click instead, so keyboard users reach the caller's handler too: Enter on
// keydown and Space on keyup, as a native button does. Keys pressed on a focusable child
// (the upgrade badge handles its own) are left alone.
const LOCKED_TAB_TRIGGER_PROPS = {
  onMouseDown: preventDefault,
  onFocus: preventDefault,
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (event.key === 'Enter') event.currentTarget.click();
  },
  onKeyUp: (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget || event.key !== ' ') return;
    event.preventDefault();
    event.currentTarget.click();
  },
};

interface IUnifiedSettingGroup {
  key: 'personal' | 'space';
  title: string;
  entity: ReactNode;
  tabs: IUnifiedSettingListItem[];
}

export interface IUnifiedSettingDialogContentProps {
  tab: UnifiedSettingTab;
  onTabChange: (tab: UnifiedSettingTab) => void;
  entry: 'personal' | 'space';
  defaultTab: UnifiedSettingTab;
  contentOnly?: boolean;
  spaceId?: string;
  includeSpaceSettings?: boolean;
  extraPersonalTabs?: IUnifiedSettingListItem[];
  extraSpaceTabs?: IUnifiedSettingListItem[];
  /** Appended to the Developer tools tabs (the enterprise edition adds MCP). */
  extraDeveloperTabs?: IUnifiedSettingSubTab[];
  /** Extra rows under account security (the enterprise edition adds signed-in devices). */
  accountSecurityItems?: ReactNode;
  /** Replaces the personal Integrations page (the enterprise edition adds secrets + usage). */
  integrationContent?: ReactNode;
  renderTabTrigger?: (
    item: IUnifiedSettingListItem,
    ctx: IUnifiedSettingRenderContext,
    renderDefaultTrigger: (overrides?: IUnifiedSettingTriggerOverrides) => ReactElement
  ) => ReactElement;
}

export const UnifiedSettingDialogContent = ({
  tab,
  onTabChange,
  entry,
  defaultTab,
  contentOnly = false,
  spaceId: spaceIdProp,
  includeSpaceSettings = true,
  extraPersonalTabs,
  extraSpaceTabs,
  extraDeveloperTabs,
  accountSecurityItems,
  integrationContent,
  renderTabTrigger,
}: IUnifiedSettingDialogContentProps) => {
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const mobileNavigationTriggerRef = useRef<HTMLButtonElement>(null);
  const activeMobileItemRef = useRef<HTMLButtonElement>(null);
  const contentDir = useContentDir();
  const { t } = useTranslation([
    ...new Set([...settingConfig.i18nNamespaces, ...spaceConfig.i18nNamespaces]),
  ]);
  const { user } = useSession();
  const routeParams = useParams<{ spaceId?: string }>();
  const base = useBase() as { spaceId?: string } | undefined;
  const resolvedSpaceId = includeSpaceSettings
    ? (spaceIdProp ?? routeParams?.spaceId ?? base?.spaceId)
    : undefined;

  const { data: space } = useQuery({
    queryKey: ReactQueryKeys.space(resolvedSpaceId as string),
    queryFn: ({ queryKey }) => getSpaceById(queryKey[1] as string).then((res) => res.data),
    enabled: Boolean(resolvedSpaceId),
  });

  const canAccessSpaceSettings = includeSpaceSettings && space?.role === Role.Owner;
  const isSpaceEntry = entry === 'space' && Boolean(resolvedSpaceId);
  const shouldKeepSpaceEntry = isSpaceEntry && !canAccessSpaceSettings;

  const personalTabs = useMemo<IUnifiedSettingListItem[]>(() => {
    const developerTabs: IUnifiedSettingSubTab[] = [
      {
        key: PersonalSettingTab.PersonalAccessToken,
        name: t('setting:personalAccessToken'),
        content: <PersonalAccessTokenSection />,
      },
      {
        key: PersonalSettingTab.OAuthApp,
        name: t('setting:oauthApps'),
        content: <OAuthAppSection />,
      },
      {
        key: PersonalSettingTab.TeableSkill,
        name: t('common:settings.setting.teableSkill'),
        content: <TeableSkillSection />,
      },
      ...(extraDeveloperTabs ?? []),
    ];

    return [
      {
        key: PersonalSettingTab.Profile,
        name: t('settings.account.tab'),
        Icon: User,
        content: <Account securityItems={accountSecurityItems} />,
      },
      {
        key: PersonalSettingTab.System,
        name: t('settings.setting.title'),
        Icon: Settings,
        content: <System />,
      },
      {
        key: PersonalSettingTab.Integration,
        name: t('settings.integration.title'),
        Icon: Link,
        content: integrationContent ?? <Integration />,
      },
      {
        key: PersonalSettingTab.DeveloperTools,
        name: t('common:settings.developerTools.title'),
        Icon: Code2,
        aliases: developerTabs.map(({ key }) => key),
        content: (ctx) => (
          <DeveloperToolsSection
            tabs={developerTabs.map(({ key, name, content }) => ({
              key,
              name,
              content: typeof content === 'function' ? content(ctx) : content,
            }))}
            tab={ctx.tab}
            onTabChange={ctx.onTabChange}
          />
        ),
      },
      ...(extraPersonalTabs ?? []),
    ];
  }, [accountSecurityItems, extraDeveloperTabs, extraPersonalTabs, integrationContent, t]);

  const spaceTabs = useMemo<IUnifiedSettingListItem[]>(() => {
    if (!resolvedSpaceId || !canAccessSpaceSettings) {
      return [];
    }

    return [
      {
        key: SpaceSettingTab.General,
        name: t('space:spaceSetting.general'),
        Icon: Settings2,
        content: ({ resolvedSpaceId }) => <GeneralPage spaceId={resolvedSpaceId} />,
      },
      {
        key: SpaceSettingTab.Collaborator,
        name: t('space:spaceSetting.collaborators'),
        Icon: Users,
        content: ({ resolvedSpaceId }) => <CollaboratorPage spaceId={resolvedSpaceId} />,
      },
      ...(extraSpaceTabs ?? []),
    ];
  }, [canAccessSpaceSettings, extraSpaceTabs, resolvedSpaceId, t]);

  const orderedGroups = useMemo<IUnifiedSettingGroup[]>(() => {
    const groups: IUnifiedSettingGroup[] = [
      {
        key: 'personal' as const,
        title: t('common:settings.personal.title'),
        entity: user ? (
          <div className="flex min-w-0 items-center justify-start gap-2 px-1">
            <UserAvatar className="size-8 shrink-0 rounded-full border" user={user} />
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
              {user.name}
            </span>
          </div>
        ) : null,
        tabs: personalTabs,
      },
      {
        key: 'space' as const,
        title: t('common:noun.space'),
        entity:
          resolvedSpaceId && space ? (
            <div className="flex min-w-0 items-center justify-start gap-2 px-1">
              <SpaceAvatar
                name={space.name}
                avatar={space.avatar}
                className="size-8 shrink-0 rounded-sm border"
              />
              <span
                dir={contentDir}
                className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
              >
                {space.name}
              </span>
            </div>
          ) : null,
        tabs: spaceTabs,
      },
    ].filter((group) => group.tabs.length > 0);

    if (entry === 'space') {
      return groups.sort((a, b) => (a.key === 'space' ? -1 : b.key === 'space' ? 1 : 0));
    }

    return groups.sort((a, b) => (a.key === 'personal' ? -1 : b.key === 'personal' ? 1 : 0));
  }, [contentDir, entry, personalTabs, resolvedSpaceId, space, spaceTabs, t, user]);

  const showSidebar = !contentOnly && orderedGroups.length > 0;
  const availableTabs = useMemo(
    () =>
      orderedGroups.flatMap((group) =>
        group.tabs.flatMap(({ key, aliases }) => [key, ...(aliases ?? [])])
      ),
    [orderedGroups]
  );
  // The sidebar item that shows `tab`: the item itself, or the one hosting it as an alias.
  const activeTab = useMemo(
    () =>
      orderedGroups
        .flatMap((group) => group.tabs)
        .find((item) => item.key === tab || item.aliases?.includes(tab))?.key ?? tab,
    [orderedGroups, tab]
  );

  useEffect(() => {
    if (availableTabs.includes(tab)) {
      return;
    }

    if (shouldKeepSpaceEntry) {
      return;
    }

    const fallbackTab = availableTabs.includes(defaultTab) ? defaultTab : availableTabs[0];

    if (fallbackTab && fallbackTab !== tab) {
      onTabChange(fallbackTab);
    }
  }, [availableTabs, defaultTab, onTabChange, shouldKeepSpaceEntry, tab]);

  const renderContext = useMemo<IUnifiedSettingRenderContext>(
    () => ({ tab, onTabChange, resolvedSpaceId, showSidebar }),
    [tab, onTabChange, resolvedSpaceId, showSidebar]
  );

  const allTabs = useMemo(() => orderedGroups.flatMap((group) => group.tabs), [orderedGroups]);

  const handleTabChange = useCallback(
    (nextTab: UnifiedSettingTab) => {
      onTabChange(nextTab);
      setMobileNavigationOpen(false);
    },
    [onTabChange]
  );

  const mobileNavigationContext = useMemo(
    () => ({
      open: mobileNavigationOpen,
      onOpen: () => setMobileNavigationOpen(true),
      triggerRef: mobileNavigationTriggerRef,
    }),
    [mobileNavigationOpen]
  );

  useEffect(() => {
    if (!mobileNavigationOpen) {
      return;
    }

    const frame = requestAnimationFrame(() => {
      activeMobileItemRef.current?.scrollIntoView({ block: 'nearest' });
    });

    return () => cancelAnimationFrame(frame);
  }, [mobileNavigationOpen, activeTab]);

  if (shouldKeepSpaceEntry) {
    return <div className="h-full" />;
  }

  return (
    <MobileSettingNavigationProvider value={showSidebar ? mobileNavigationContext : null}>
      <Tabs
        defaultValue={defaultTab}
        value={activeTab}
        onValueChange={handleTabChange}
        className="flex h-full min-h-0 gap-0 overflow-hidden"
      >
        {showSidebar && (
          <TabsList className="hidden h-full w-60 shrink-0 flex-col items-stretch justify-start gap-8 overflow-y-auto rounded-none border-e bg-muted p-4 shadow-none sm:flex">
            {orderedGroups.map((group) => (
              <div key={group.key} className="flex flex-col gap-2">
                <div className="space-y-3">
                  <p className="ps-2 text-sm font-semibold text-muted-foreground">{group.title}</p>
                  {group.entity}
                </div>
                <div className="flex flex-col">
                  {group.tabs.map((item) => {
                    const renderDefaultTrigger = (
                      overrides?: IUnifiedSettingTriggerOverrides
                    ): ReactElement => (
                      <TabsTrigger
                        key={item.key}
                        value={item.key}
                        className="h-8 w-full cursor-pointer justify-start gap-2 rounded-md px-2 font-normal data-[state=active]:bg-surface data-[state=active]:font-medium data-[state=active]:shadow-none hover:bg-primary/5"
                        disabled={overrides?.disabled ?? item.disabled}
                        {...(overrides?.locked ? LOCKED_TAB_TRIGGER_PROPS : {})}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center justify-start gap-2">
                            <item.Icon className="size-4 shrink-0" />
                            <span className="truncate">{item.name}</span>
                          </div>
                          <span className="inline-flex">{overrides?.badge ?? item.badge}</span>
                        </div>
                      </TabsTrigger>
                    );

                    return renderTabTrigger
                      ? renderTabTrigger(item, renderContext, renderDefaultTrigger)
                      : renderDefaultTrigger();
                  })}
                </div>
              </div>
            ))}
          </TabsList>
        )}

        {allTabs.map((item) => (
          <TabsContent
            key={item.key}
            tabIndex={-1}
            value={item.key}
            className={
              item.contentClassName ??
              (spaceTabs.some((spaceTab) => spaceTab.key === item.key)
                ? cn('mt-0 min-w-0 flex-1 focus-visible:outline-none', {
                    'overflow-y-auto overflow-x-hidden': showSidebar,
                  })
                : 'mt-0 size-full overflow-y-auto overflow-x-hidden')
            }
          >
            {typeof item.content === 'function' ? item.content(renderContext) : item.content}
          </TabsContent>
        ))}

        {showSidebar && (
          <Drawer open={mobileNavigationOpen} onOpenChange={setMobileNavigationOpen}>
            <DrawerContent
              aria-describedby={undefined}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                mobileNavigationTriggerRef.current?.focus({ preventScroll: true });
              }}
            >
              <DrawerHeader closeLabel={t('common:actions.close')}>
                <DrawerTitle>{t('common:settings.nav.settings')}</DrawerTitle>
              </DrawerHeader>
              <DrawerBody className="p-2">
                {orderedGroups.map((group, groupIndex) => (
                  <div key={group.key} className={cn(groupIndex > 0 && 'mt-2 border-t pt-2')}>
                    <div className="space-y-2 px-3 py-2">
                      <p className="text-xs text-muted-foreground">{group.title}</p>
                      {group.entity}
                    </div>
                    {/* Any entry closes the drawer first, including a locked one whose
                        click the caller takes over (e.g. to open the paywall). */}
                    <div
                      role="group"
                      aria-label={group.title}
                      className="flex flex-col"
                      onClickCapture={() => setMobileNavigationOpen(false)}
                    >
                      {group.tabs.map((item) => {
                        const renderDefaultTrigger = (
                          overrides?: IUnifiedSettingTriggerOverrides
                        ): ReactElement => {
                          const isActive = activeTab === item.key;

                          return (
                            <button
                              key={item.key}
                              ref={isActive ? activeMobileItemRef : undefined}
                              type="button"
                              aria-pressed={overrides?.locked ? undefined : isActive}
                              disabled={overrides?.disabled ?? item.disabled}
                              className={cn(
                                'flex h-9 w-full items-center gap-2 rounded-md px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
                                isActive && 'bg-accent text-accent-foreground'
                              )}
                              onClick={
                                overrides?.locked ? undefined : () => handleTabChange(item.key)
                              }
                            >
                              <item.Icon className="size-4 shrink-0" />
                              <span className="min-w-0 flex-1 truncate text-start">
                                {item.name}
                              </span>
                              <span className="inline-flex shrink-0">
                                {overrides?.badge ?? item.badge}
                              </span>
                              {isActive && <Check className="size-4 shrink-0" />}
                            </button>
                          );
                        };

                        return renderTabTrigger
                          ? renderTabTrigger(item, renderContext, renderDefaultTrigger)
                          : renderDefaultTrigger();
                      })}
                    </div>
                  </div>
                ))}
              </DrawerBody>
              <DrawerSafeArea />
            </DrawerContent>
          </Drawer>
        )}
      </Tabs>
    </MobileSettingNavigationProvider>
  );
};
