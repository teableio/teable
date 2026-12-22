import { useQuery } from '@tanstack/react-query';
import { useSession } from '@teable/sdk/hooks';
import {
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@teable/ui-lib/shadcn';
import { ArrowUpRight, Loader2 } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import type { ReactNode } from 'react';
import { spaceConfig } from '@/features/i18n/space.config';
import { otherSpaces, retryDirectory, siteOf, sites } from '../../../components/space/region';
import { SpaceAvatar } from '../../../components/space/SpaceAvatar';

type RemoteSpace = Awaited<ReturnType<typeof otherSpaces>>[number];

/** The remote site supplies memberships. Only the local site knows the pair. */
function useDirectory(open: boolean) {
  const { user } = useSession();
  const { t } = useTranslation(spaceConfig.i18nNamespaces);
  const site = typeof window === 'undefined' ? undefined : siteOf(window.location.origin);
  const enabled = !!site && !!user?.id && open;
  const query = useQuery({
    queryKey: ['regional-spaces', site, user?.id],
    queryFn: ({ signal }) => otherSpaces(site!, signal),
    enabled,
    retry: retryDirectory,
    retryDelay: 150,
    gcTime: 0,
  });
  const label = site === 'cn' ? t('space:action.overseas') : t('space:action.china');
  const loading = enabled && query.isFetching;
  const unavailable = enabled && query.isError && !loading;
  const feedback = loading ? (
    <span
      role="status"
      className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
    >
      <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
      <span className="sr-only">{t('common:actions.loading')}</span>
      {label}
    </span>
  ) : unavailable ? (
    <div className="flex items-center justify-between gap-2 px-4 py-1.5 text-xs text-muted-foreground">
      <button
        type="button"
        className="text-start hover:underline"
        onClick={() => void query.refetch()}
      >
        {t('space:action.otherRegionUnavailable')}
      </button>
      <a
        className="inline-flex shrink-0 items-center gap-1 text-foreground hover:underline"
        referrerPolicy="no-referrer"
        href={sites[site === 'cn' ? 'global' : 'cn'] + '/space?view=projects'}
      >
        {label}
        <ArrowUpRight aria-hidden="true" className="size-3.5" />
      </a>
    </div>
  ) : null;
  return { rows: enabled && query.isSuccess ? query.data : [], label, loading, feedback };
}

function RegionalName({ space, label }: { space: RemoteSpace; label: string }) {
  return (
    <>
      <SpaceAvatar name={space.name} className="size-6" />
      <span className="min-w-0 flex-1 truncate text-sm">{space.name}</span>
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
        {label}
      </span>
    </>
  );
}

/** Keep foreign memberships out of local project, billing and permission queries. */
export function LinkedSpaces() {
  const { rows, label, feedback } = useDirectory(true);
  return (
    <>
      {feedback}
      {rows.map((space) => (
        <a
          key={space.href}
          className="flex h-10 items-center gap-2 rounded-md p-2 hover:bg-accent"
          referrerPolicy="no-referrer"
          href={space.href}
        >
          <RegionalName space={space} label={label} />
        </a>
      ))}
    </>
  );
}

export function SpaceOptions({
  open,
  searchPlaceholder,
  children = [],
}: {
  open: boolean;
  searchPlaceholder: string;
  children?: ReactNode[];
}) {
  const { t } = useTranslation(spaceConfig.i18nNamespaces);
  const { rows, label, loading, feedback } = useDirectory(open);
  const options = [...children];
  for (const space of rows) {
    const key = space.region + ':' + space.id;
    const item = (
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
        <RegionalName space={space} label={label} />
      </CommandItem>
    );
    // Keep the account's paired destination visible from any local space.
    if (space.isPaired) options.splice(1, 0, item);
    else options.push(item);
  }
  return (
    <>
      <div className="relative px-4 pb-2 pt-4">
        <CommandInput
          placeholder={searchPlaceholder}
          className={loading ? 'pe-16' : undefined}
          containerClassName="h-8 px-2 border rounded-md"
        />
        {loading && (
          <div className="pointer-events-none absolute end-6 top-4 flex h-8 items-center">
            {feedback}
          </div>
        )}
      </div>
      {!loading && feedback}
      <CommandList className="max-h-[200px]">
        {!feedback && <CommandEmpty>{t('common:noResult')}</CommandEmpty>}
        <CommandGroup className="px-2 py-0">{options}</CommandGroup>
      </CommandList>
    </>
  );
}
