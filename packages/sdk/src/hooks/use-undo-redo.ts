import { generateOperationId, HttpError } from '@teable/core';
import type { IUndoVo } from '@teable/openapi';
import { ensureUndoRedoWindowIdHeader, redoStream, undoStream } from '@teable/openapi';
import { sonner } from '@teable/ui-lib';
import { useCallback } from 'react';
import type { ILocaleFunction } from '../context/app/i18n';
import { useTranslation } from '../context/app/i18n';
import { getHttpErrorMessage, getLocalizationMessage } from '../context/app/queryClient';
import { useTableId } from './use-table-id';

const { toast } = sonner;

const toastDuration = 1500;
const loadingToastDuration = Infinity;

const formatProgressMessage = (label: string, processedCount: number, totalCount: number) => {
  if (totalCount <= 0) {
    return label;
  }
  return `${label} ${processedCount}/${totalCount}`;
};

// A request rejected before the stream opened is an HttpError, which may carry a translation.
const getErrorMessage = (error: unknown, t: ILocaleFunction) => {
  if (error instanceof Error) {
    return getHttpErrorMessage(error, t) || error.message;
  }
  return String(error);
};

// A failed replay arrives as a stream event: show its translation when it carries one.
export const getUndoRedoFailureMessage = (data: IUndoVo, t: ILocaleFunction) =>
  (data.errorLocalization && getLocalizationMessage(data.errorLocalization, t)) ||
  data.errorMessage;

const showTransientToastAfterLoading = (toastId: string | number, message: string) => {
  toast.dismiss(toastId);
  toast(message, { duration: toastDuration });
};

export const useUndoRedo = () => {
  const tableId = useTableId();
  const { t } = useTranslation();
  const performUndo = useCallback(async () => {
    if (!tableId) {
      toast(t('undoRedo.nothingToUndo'), { duration: toastDuration });
      return;
    }
    const toastId = toast.loading(t('undoRedo.undoing'), { duration: loadingToastDuration });
    try {
      const windowId = ensureUndoRedoWindowIdHeader();
      const actionId = generateOperationId();
      const request = () =>
        undoStream(tableId, {
          headers: new Headers([
            ['X-Window-Id', windowId],
            ['Idempotency-Key', actionId],
          ]),
          onProgress: (progress) => {
            toast.loading(
              formatProgressMessage(
                t('undoRedo.undoing'),
                progress.processedCount,
                progress.totalCount
              ),
              { id: toastId, duration: loadingToastDuration }
            );
          },
        });
      // A transport interruption can hide a committed result. Retry this gesture once,
      // with the same window and key. A later keyboard gesture starts a new operation.
      const res = await request().catch((error: unknown) => {
        if (error instanceof HttpError && error.status > 0) throw error;
        return request();
      });
      const { recordRestore } = res.data;
      if (recordRestore && res.data.status !== 'failed' && res.data.status !== 'empty') {
        const details = [
          t('undoRedo.recordsRestored', recordRestore),
          recordRestore.permanentlyCleared &&
            t('undoRedo.recordsPermanentlyCleared', { count: recordRestore.permanentlyCleared }),
          recordRestore.alreadyPresent &&
            t('undoRedo.recordsAlreadyPresent', { count: recordRestore.alreadyPresent }),
          recordRestore.unknown &&
            t('undoRedo.recordsUnavailable', { count: recordRestore.unknown }),
        ];
        const message = details.filter(Boolean).join(' ');
        if (
          res.data.status === 'fulfilled' ||
          recordRestore.restored + recordRestore.alreadyPresent === recordRestore.requested
        ) {
          toast.success(message, { id: toastId, duration: toastDuration });
        } else {
          toast.error(message, { id: toastId });
        }
        return;
      }
      if (res.data.status === 'fulfilled') {
        toast.success(t('undoRedo.undoSucceed'), { id: toastId, duration: toastDuration });
        return;
      }
      if (res.data.status === 'empty') {
        showTransientToastAfterLoading(toastId, t('undoRedo.nothingToUndo'));
        return;
      }
      throw new Error(getUndoRedoFailureMessage(res.data, t));
    } catch (e) {
      toast.error(`${t('undoRedo.undoFailed')}: ${getErrorMessage(e, t)}`, {
        id: toastId,
      });
    }
  }, [t, tableId]);

  const performRedo = useCallback(async () => {
    if (!tableId) {
      toast(t('undoRedo.nothingToRedo'), { duration: toastDuration });
      return;
    }

    const toastId = toast.loading(t('undoRedo.redoing'), { duration: loadingToastDuration });
    try {
      const res = await redoStream(tableId, {
        onProgress: (progress) => {
          toast.loading(
            formatProgressMessage(
              t('undoRedo.redoing'),
              progress.processedCount,
              progress.totalCount
            ),
            { id: toastId, duration: loadingToastDuration }
          );
        },
      });
      if (res.data.status === 'fulfilled') {
        toast.success(t('undoRedo.redoSucceed'), { id: toastId, duration: toastDuration });
        return;
      }
      if (res.data.status === 'empty') {
        showTransientToastAfterLoading(toastId, t('undoRedo.nothingToRedo'));
        return;
      }
      throw new Error(getUndoRedoFailureMessage(res.data, t));
    } catch (e) {
      toast.error(`${t('undoRedo.redoFailed')}: ${getErrorMessage(e, t)}`, {
        id: toastId,
      });
    }
  }, [t, tableId]);

  return { undo: performUndo, redo: performRedo };
};
