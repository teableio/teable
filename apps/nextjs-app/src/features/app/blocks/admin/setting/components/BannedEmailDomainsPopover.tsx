import { isValidBannedEmailDomain } from '@teable/openapi';
import { Button, cn, Input, Popover, PopoverContent, PopoverTrigger } from '@teable/ui-lib/shadcn';
import { Search, X } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import { useState } from 'react';

interface ISearchableDomainListProps {
  domains: string[];
  onRemove: (domain: string) => void;
  disabled?: boolean;
}

const SearchableDomainList = ({ domains, onRemove, disabled }: ISearchableDomainListProps) => {
  const { t } = useTranslation('common');
  const [search, setSearch] = useState('');

  const keyword = search.trim().toLowerCase();
  const matchedDomains = domains.filter((domain) => domain.toLowerCase().includes(keyword));

  return (
    <>
      <div className="relative border-b p-2">
        <Search className="pointer-events-none absolute start-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="h-8 ps-8"
          aria-label={t('actions.search')}
          placeholder={t('actions.search')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {matchedDomains.length > 0 ? (
        <ul className="max-h-64 overflow-y-auto p-1">
          {matchedDomains.map((domain) => (
            <li
              key={domain}
              className="flex items-center justify-between gap-2 rounded-sm py-1 pe-1 ps-2 text-sm hover:bg-accent"
            >
              <span
                className={cn(
                  'min-w-0 truncate',
                  !isValidBannedEmailDomain(domain) && 'text-destructive'
                )}
                title={domain}
              >
                {domain}
              </span>
              <button
                type="button"
                className="shrink-0 rounded-sm p-1 text-muted-foreground hover:text-foreground"
                aria-label={`${t('actions.delete')} ${domain}`}
                disabled={disabled}
                onClick={() => onRemove(domain)}
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="p-4 text-center text-sm text-muted-foreground">{t('noResult')}</p>
      )}
    </>
  );
};

export const BannedEmailDomainsPopover = (props: ISearchableDomainListProps) => {
  const { t } = useTranslation('common');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-auto py-0.5 text-muted-foreground"
        >
          {t('commandPalette.showAll')} ({props.domains.length})
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <SearchableDomainList {...props} />
      </PopoverContent>
    </Popover>
  );
};
