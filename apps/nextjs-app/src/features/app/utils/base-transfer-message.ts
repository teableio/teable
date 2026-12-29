import { HttpError, localizationSchema } from '@teable/core';
import type { TFunction } from 'i18next';

type TransferTranslator = TFunction<'common' | 'sdk' | 'space'>;
const messagesSchema = localizationSchema.array().nonempty();

// The stream and the live notification can report the same export failure in either order.
export const exportFailureToastId = (baseId: string, reason: string) =>
  `base-export-failed:${baseId}:${reason}`;

/** Use all translated lines or the complete original diagnostic, including on mixed-version clients. */
export const translateTransferMessages = (messages: unknown, t: TransferTranslator) => {
  if (!messages) return undefined;
  const parsed = messagesSchema.safeParse(messages);
  if (!parsed.success) return undefined;

  const lines: string[] = [];
  for (const { i18nKey, context } of parsed.data) {
    if (!/^httpErrors\.base\.queryTransfer\.\w+$/.test(i18nKey)) return undefined;
    if (context && Object.values(context).some((value) => typeof value !== 'string'))
      return undefined;
    // Rendered as React text. Treat names from the archive as values, never as i18next options.
    let incomplete = false;
    const line = t(`sdk:${i18nKey}`, {
      replace: context ?? {},
      defaultValue: '',
      interpolation: { escapeValue: false, skipOnVariables: true },
      missingInterpolationHandler: () => {
        incomplete = true;
        return '';
      },
    });
    if (incomplete || !line || line === i18nKey || line === `sdk:${i18nKey}`) return undefined;
    lines.push(line);
  }
  return lines.join('\n');
};

export const translateTransferError = (data: unknown, t: TransferTranslator) => {
  if (
    data &&
    typeof data === 'object' &&
    'domainCode' in data &&
    data.domainCode === 'base.library_transfer_invalid' &&
    'transferMessages' in data
  ) {
    return translateTransferMessages(data.transferMessages, t);
  }
  return undefined;
};

export const translateTransferWarning = (
  warning: unknown,
  messages: unknown,
  t: TransferTranslator
) => translateTransferMessages(messages, t) ?? (typeof warning === 'string' ? warning : undefined);

/** V2 preview returns the domain code alongside details. Only expose this public validation failure. */
export const getTransferPreviewMessage = (error: unknown, t: TransferTranslator) => {
  if (!(error instanceof HttpError) || error.status !== 400) return undefined;
  const data = error.data;
  const domainCode =
    data && typeof data === 'object' && 'domainCode' in data ? data.domainCode : error.code;
  if (domainCode !== 'base.library_transfer_invalid') return undefined;
  const details = data && typeof data === 'object' && 'details' in data ? data.details : data;
  const messages =
    details && typeof details === 'object' && 'transferMessages' in details
      ? details.transferMessages
      : undefined;
  return translateTransferMessages(messages, t) ?? error.message;
};
