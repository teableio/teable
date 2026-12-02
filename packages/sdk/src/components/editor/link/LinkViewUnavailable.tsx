import type { ICustomHttpExceptionData, IHttpError } from '@teable/core';
import { useTranslation } from '../../../context/app/i18n';
import { getHttpErrorMessage, getHttpErrorTitle } from '../../../context/app/queryClient';

/**
 * Stands in for the linked table's records when its link view cannot be read, for example when
 * the table is outside the share the visitor came through. A refused lookup raises no toast, so
 * without this the picker is an empty dialog.
 *
 * The server's localized message says why. One without a translation is written for a log (it
 * names ids), so the translated name of its error code stands in for it.
 */
export const LinkViewUnavailable = ({ error }: { error: unknown }) => {
  const { t } = useTranslation();
  const { data } = error as IHttpError;
  const isLocalized = Boolean((data as ICustomHttpExceptionData | undefined)?.localization);
  return (
    <div className="flex size-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
      {isLocalized ? getHttpErrorMessage(error, t) : getHttpErrorTitle(error, t)}
    </div>
  );
};
