import { cn, Input } from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { useId } from 'react';
import { getShareLinkProblem } from './share-link';

/** The shared-base link that view settings are read through, with how to get one. */
export const ShareLinkField = (props: {
  value: string;
  onChange: (value: string) => void;
  selectedBaseId: string;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
}) => {
  const { value, onChange, selectedBaseId, disabled, placeholder, className } = props;
  const { t } = useTranslation(['space']);
  const id = useId();
  const problem = getShareLinkProblem(value, selectedBaseId);
  return (
    <div className={cn('space-y-1.5', className)}>
      <Input
        value={value}
        disabled={disabled}
        aria-label={t('space:airtableImport.viewConfig.linkPlaceholder')}
        aria-invalid={!!problem}
        aria-describedby={problem ? `${id}-problem ${id}-steps` : `${id}-steps`}
        placeholder={placeholder ?? t('space:airtableImport.viewConfig.linkPlaceholder')}
        onChange={(e) => onChange(e.target.value)}
      />
      {problem && (
        <p id={`${id}-problem`} className="text-xs text-destructive">
          {problem === 'mismatch'
            ? t('space:airtableImport.viewConfig.mismatch')
            : t('space:airtableImport.viewConfig.notSharedBase')}
        </p>
      )}
      <ol
        id={`${id}-steps`}
        className="list-decimal space-y-0.5 ps-4 text-xs text-muted-foreground"
      >
        <li>{t('space:airtableImport.viewConfig.helpStep1')}</li>
        <li>{t('space:airtableImport.viewConfig.helpStep2')}</li>
        <li>{t('space:airtableImport.viewConfig.helpStep3')}</li>
      </ol>
    </div>
  );
};
