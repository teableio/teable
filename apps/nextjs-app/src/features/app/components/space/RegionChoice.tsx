import { cn } from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { useEffect, useState } from 'react';
import { spaceConfig } from '@/features/i18n/space.config';
import { regionUrl, siteOf, signupSite, type ISite } from './region';

export const RegionChoice = ({
  signup = false,
  country,
}: {
  signup?: boolean;
  country?: string;
}) => {
  const { t } = useTranslation(spaceConfig.i18nNamespaces);
  const [site, setSite] = useState<ISite>();
  useEffect(() => {
    const here = siteOf(window.location.origin);
    setSite(here);
  }, []);
  if (!site) return null;
  const suggested = signup
    ? signupSite(country, Intl.DateTimeFormat().resolvedOptions().timeZone)
    : undefined;
  const regions: ISite[] = ['global', 'cn'];
  return (
    <div className="mb-2 flex items-center justify-between gap-2 text-sm">
      <span className="text-muted-foreground">{t('space:action.spaceRegion')}</span>
      <div className="flex shrink-0 gap-0.5 rounded-md bg-muted p-1">
        {regions.map((region) => {
          const label = region === 'cn' ? t('space:action.china') : t('space:action.overseas');
          const style = cn(
            'rounded px-2 py-1 text-xs',
            region === site
              ? 'bg-background font-medium shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          );
          return region === site ? (
            <span key={region} aria-current="true" className={style}>
              {label}
            </span>
          ) : (
            <a
              key={region}
              className={style}
              href={regionUrl(region, signup)}
              referrerPolicy="no-referrer"
            >
              {label}
              {suggested === region && (
                <span className="ms-1">({t('space:action.suggested')})</span>
              )}
            </a>
          );
        })}
      </div>
    </div>
  );
};
