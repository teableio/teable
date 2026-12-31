import { isValidBannedEmailDomain, normalizeBannedEmailDomains } from '@teable/openapi';
import { Badge, Input, Label } from '@teable/ui-lib/shadcn';
import { X } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { BannedEmailDomainsPopover } from './BannedEmailDomainsPopover';

const RECENT_DOMAIN_COUNT = 8;

export const BannedEmailDomains = ({
  bannedEmailDomains,
  onChange,
  disabled,
}: {
  bannedEmailDomains?: string[] | null;
  onChange: (domains: string[]) => Promise<unknown> | void;
  disabled?: boolean;
}) => {
  const { t } = useTranslation('common');
  const [domains, setDomains] = useState<string[]>(bannedEmailDomains ?? []);
  const [input, setInput] = useState('');
  const [hasInvalidInput, setHasInvalidInput] = useState(false);

  const bannedDomains = new Set(
    domains.filter(isValidBannedEmailDomain).map((domain) => domain.toLowerCase())
  );
  const candidates = normalizeBannedEmailDomains(input);
  const invalidDomains = candidates.filter((domain) => !isValidBannedEmailDomain(domain));
  const duplicateDomains = candidates.filter((domain) => bannedDomains.has(domain));
  const newDomains = candidates.filter(
    (domain) => isValidBannedEmailDomain(domain) && !bannedDomains.has(domain)
  );
  const hasDuplicateInput = !hasInvalidInput && duplicateDomains.length > 0;
  const newestFirst = [...domains].reverse();

  // Legacy entries that predate validation stay visible as removable
  // destructive chips, but are never sent back to the server.
  const save = (next: string[]) => {
    setDomains(next);
    void onChange(next.filter(isValidBannedEmailDomain));
  };

  const dropFromInput = (domain: string) => {
    const remaining = candidates.filter((candidate) => candidate !== domain.toLowerCase());
    if (remaining.length === candidates.length) {
      return;
    }
    setInput(remaining.join(' '));
    setHasInvalidInput(
      hasInvalidInput && remaining.some((candidate) => !isValidBannedEmailDomain(candidate))
    );
  };

  const removeDomain = (domain: string) => {
    save(domains.filter((d) => d !== domain));
    dropFromInput(domain);
  };

  const commitInput = () => {
    if (newDomains.length) {
      save([...domains, ...newDomains]);
    }
    const retained = invalidDomains.length ? invalidDomains : duplicateDomains;
    setInput(retained.join(' '));
    setHasInvalidInput(invalidDomains.length > 0);
  };

  const commitOnEnter = (field: HTMLInputElement) => {
    flushSync(commitInput);
    if (!invalidDomains.length) {
      field.select();
    }
  };

  return (
    <div className="space-y-1 rounded-lg border bg-card p-4 shadow-sm">
      <Label htmlFor="banned-email-domains">{t('admin.setting.bannedEmailDomains')}</Label>
      <div className="text-xs text-muted-foreground">
        {t('admin.setting.bannedEmailDomainsDescription')}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-2">
        <Input
          id="banned-email-domains"
          className="h-8 max-w-sm"
          placeholder={t('admin.setting.bannedEmailDomainsInvalid')}
          value={input}
          disabled={disabled}
          onChange={(e) => {
            setInput(e.target.value);
            setHasInvalidInput(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitOnEnter(e.currentTarget);
            }
          }}
          onBlur={commitInput}
        />
        {hasInvalidInput && (
          <span className="text-xs text-destructive">
            {t('admin.setting.bannedEmailDomainsInvalid')}
          </span>
        )}
        {hasDuplicateInput && (
          <span className="text-xs text-muted-foreground">
            {t('admin.setting.bannedEmailDomainsDuplicate')}
          </span>
        )}
      </div>
      {domains.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-2">
          {newestFirst.slice(0, RECENT_DOMAIN_COUNT).map((domain) => (
            <Badge
              key={domain}
              variant={isValidBannedEmailDomain(domain) ? 'secondary' : 'destructive'}
              className="gap-1 font-normal"
            >
              {domain}
              <button
                type="button"
                aria-label={`${t('actions.delete')} ${domain}`}
                disabled={disabled}
                onClick={() => removeDomain(domain)}
              >
                <X className="size-3" />
              </button>
            </Badge>
          ))}
          {domains.length > RECENT_DOMAIN_COUNT && (
            <BannedEmailDomainsPopover
              domains={newestFirst}
              onRemove={removeDomain}
              disabled={disabled}
            />
          )}
        </div>
      )}
    </div>
  );
};
