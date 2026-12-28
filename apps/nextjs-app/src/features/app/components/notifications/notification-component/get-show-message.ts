import type { ILocalization } from '@teable/core';
import type { INotificationVo } from '@teable/openapi';
import { getLocalizationMessage } from '@teable/sdk/context';
import type { ILocaleFunction } from '@teable/sdk/context/app/i18n';
import { escape } from 'lodash';
import type { TFunction } from 'next-i18next';
import {
  translateTransferMessages,
  translateTransferWarning,
} from '@/features/app/utils/base-transfer-message';
import { sanitizeNotificationMessage } from './sanitize-notification-message';

/**
 * Resolve a notification's display message. The result is rendered via
 * dangerouslySetInnerHTML by the notification components, and part of the
 * message (the actor display name) is attacker-controlled, so the assembled
 * HTML is sanitized here — the single chokepoint both consumers share.
 */
export const getShowMessage = (
  data: Pick<INotificationVo['notifications'][number], 'message' | 'messageI18n'>,
  t: TFunction
) => {
  const { message, messageI18n } = data;
  try {
    if (!messageI18n) {
      return sanitizeNotificationMessage(message);
    }
    const parsedMessage = JSON.parse(messageI18n);
    const { i18nKey = '', context = {} } = parsedMessage as ILocalization;
    if (!i18nKey) {
      return sanitizeNotificationMessage(message);
    }
    if (i18nKey === 'email.templates.notify.exportBase.failed.message') {
      const errorMessage = translateTransferMessages(context.errorI18n, t);
      if (errorMessage) {
        // Query names are plain text even in notifications rendered as HTML.
        return sanitizeNotificationMessage(
          t('email.templates.notify.exportBase.failed.message', {
            baseName: typeof context.baseName === 'string' ? context.baseName : '',
            errorMessage,
            interpolation: { escapeValue: true, skipOnVariables: true },
          })
        );
      }
    }
    const localized = getLocalizationMessage(
      { i18nKey, context: { spaceName: '', ...context } },
      t as ILocaleFunction,
      'common'
    );
    if (i18nKey === 'email.templates.notify.exportBase.success.message') {
      const warning = translateTransferWarning(context.warning, context.warningI18n, t);
      // Only the template owns a download link. Query names and fallback text
      // must remain literal even when NotificationRow extracts links as buttons.
      if (warning)
        return sanitizeNotificationMessage(
          `${localized}<br>${escape(warning).replaceAll('\n', '<br>')}`
        );
    }
    return sanitizeNotificationMessage(localized);
  } catch {
    return sanitizeNotificationMessage(message);
  }
};
