import type { IFieldComputationRisk } from '@teable/openapi';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import { tableConfig } from '@/features/i18n/table.config';

const formatDuration = (milliseconds: number, locale: string) => {
  const [unit, divisor]: [string, number] =
    milliseconds >= 3_600_000
      ? ['hour', 3_600_000]
      : milliseconds >= 60_000
        ? ['minute', 60_000]
        : milliseconds >= 1_000
          ? ['second', 1_000]
          : ['millisecond', 1];
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit,
    unitDisplay: 'short',
    maximumFractionDigits: 2,
  }).format(milliseconds / divisor);
};

export const ComputationRiskWarning = ({
  risk,
  scopeIncomplete,
}: {
  risk: IFieldComputationRisk;
  scopeIncomplete: boolean;
}) => {
  const { t, i18n } = useTranslation(tableConfig.i18nNamespaces);
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const mainReason = risk.reasons.includes('dependencyCycle')
    ? 'dependencyCycle'
    : risk.reasons.includes('formulaKey')
      ? 'formulaKey'
      : risk.reasons[0];
  const otherReasons = risk.reasons.filter((reason) => reason !== mainReason);
  const { impact, rowCount } = risk;
  const scopeUnknown =
    scopeIncomplete || impact?.affectedTables == null || impact?.downstreamFields == null;

  return (
    <div className="flex items-start gap-2 text-sm [overflow-wrap:anywhere]">
      <AlertTriangle
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
      />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3 className="font-medium">{t('table:field.editor.computationRisk.title')}</h3>
          {impact ? (
            <span className="text-xs font-semibold">
              {t(`table:field.editor.computationRisk.impact.${impact.level}`)}
            </span>
          ) : (
            rowCount != null && (
              <span className="text-xs tabular-nums text-muted-foreground">
                {t('table:field.editor.computationRisk.estimatedRows', {
                  rows: rowCount.toLocaleString(locale),
                })}
              </span>
            )
          )}
        </div>
        {impact && (
          <>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
              <li>
                {impact.recalculationRows == null
                  ? t('table:field.editor.computationRisk.impact.unknownRows')
                  : t('table:field.editor.computationRisk.impact.rows', {
                      rows: impact.recalculationRows.toLocaleString(locale),
                    })}
              </li>
              {impact.affectedTables != null && (
                <li>
                  {t('table:field.editor.computationRisk.impact.tables', {
                    count: impact.affectedTables.toLocaleString(locale),
                  })}
                </li>
              )}
              {impact.downstreamFields != null && (
                <li>
                  {t('table:field.editor.computationRisk.impact.downstream', {
                    count: impact.downstreamFields.toLocaleString(locale),
                  })}
                </li>
              )}
              {scopeUnknown && (
                <li>{t('table:field.editor.computationRisk.impact.unknownScope')}</li>
              )}
              <li>
                {impact.durationMs
                  ? t('table:field.editor.computationRisk.impact.duration', {
                      min: formatDuration(impact.durationMs.min, locale),
                      max: formatDuration(impact.durationMs.max, locale),
                    })
                  : t('table:field.editor.computationRisk.impact.unknownDuration')}
              </li>
            </ul>
            {(!scopeUnknown || impact.execution !== 'sync') && (
              <p role="status">
                {t(`table:field.editor.computationRisk.impact.${impact.execution}`)}
              </p>
            )}
          </>
        )}
        {mainReason && <p>{t(`table:field.editor.computationRisk.reasons.${mainReason}`)}</p>}
        {otherReasons.length > 0 && (
          <details>
            <summary className="w-fit cursor-pointer py-1 text-xs text-muted-foreground hover:text-foreground">
              {t('table:field.editor.computationRisk.moreSuggestions', {
                value: otherReasons.length,
              })}
            </summary>
            <ul className="list-disc space-y-1 ps-4">
              {otherReasons.map((reason) => (
                <li key={reason}>{t(`table:field.editor.computationRisk.reasons.${reason}`)}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
};
