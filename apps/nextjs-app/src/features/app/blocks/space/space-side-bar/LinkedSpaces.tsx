import { useQuery } from '@tanstack/react-query';
import { useSession } from '@teable/sdk/hooks';
import { CommandItem, Skeleton } from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { spaceConfig } from '@/features/i18n/space.config';
import { otherSpaces, siteOf } from '../../../components/space/region';
import { SpaceAvatar } from '../../../components/space/SpaceAvatar';

/** Keep foreign memberships out of local project, billing and permission queries. */
export function LinkedSpaces({ open, plain = false }: { open: boolean; plain?: boolean }) {
  const { t } = useTranslation(spaceConfig.i18nNamespaces);
  const { user } = useSession();
  const site = typeof window === 'undefined' ? undefined : siteOf(window.location.origin);
  const query = useQuery({
    queryKey: ['regional-spaces', site, user?.id],
    queryFn: ({ signal }) => otherSpaces(site!, signal),
    enabled: !!site && !!user?.id && open,
    retry: false,
    gcTime: 0,
  });
  if (!site || !user?.id || !open) return null;
  if (query.isError)
    return (
      <button
        type="button"
        className="w-full p-2 text-start text-xs text-muted-foreground hover:underline"
        onClick={() => void query.refetch()}
      >
        {t('space:action.otherRegionUnavailable')}
      </button>
    );
  if (query.isPending)
    return (
      <div className="p-2">
        <Skeleton className="h-5 w-36" />
      </div>
    );
  const label = site === 'cn' ? t('space:action.overseas') : t('space:action.china');
  return (
    <>
      {query.data.map((space) => {
        const content = (
          <>
            <SpaceAvatar name={space.name} className="size-6" />
            <span className="min-w-0 flex-1 truncate text-sm">{space.name}</span>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {label}
            </span>
          </>
        );
        const key = space.region + ':' + space.id;
        return plain ? (
          <a
            key={key}
            className="flex h-10 items-center gap-2 rounded-md p-2 hover:bg-accent"
            referrerPolicy="no-referrer"
            href={space.href}
          >
            {content}
          </a>
        ) : (
          <CommandItem
            key={key}
            value={key}
            keywords={[space.name, label]}
            className="flex h-10 items-center gap-2 rounded-md"
            onSelect={() => {
              const link = document.createElement('a');
              link.href = space.href;
              link.referrerPolicy = 'no-referrer';
              link.click();
            }}
          >
            {content}
          </CommandItem>
        );
      })}
    </>
  );
}
