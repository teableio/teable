import { useMutation, useQueryClient } from '@tanstack/react-query';
import { generateOperationId, HttpError } from '@teable/core';
import { Clean } from '@teable/icons';
import { resetTrashItems, TrashType } from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { useBasePermission } from '@teable/sdk/hooks';
import { ConfirmDialog } from '@teable/ui-lib/base';
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from '@teable/ui-lib/shadcn';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import { useTranslation } from 'next-i18next';
import { Fragment, useState } from 'react';
import { tableConfig } from '@/features/i18n/table.config';
import { TableTrash } from './TableTrash';

interface ITableTrashDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tableId: string;
}

export const TableTrashDialog = (props: ITableTrashDialogProps) => {
  const { open, onOpenChange, tableId } = props;
  const permission = useBasePermission();
  const queryClient = useQueryClient();
  const { t } = useTranslation(tableConfig.i18nNamespaces);

  const [isConfirmVisible, setConfirmVisible] = useState(false);

  const hasResetPermission = permission?.['table|trash_reset'];

  const { mutate: mutateResetTrash } = useMutation({
    mutationFn: (actionId: string) =>
      resetTrashItems({ resourceType: TrashType.Table, resourceId: tableId }, actionId),
    retry: (attempt, error) => attempt === 0 && error instanceof HttpError && error.status === 0,
    onSuccess: ({ data }) => {
      queryClient.invalidateQueries({ queryKey: ReactQueryKeys.getTrashItems(tableId) });
      const description =
        data &&
        t('table:computeActivity.records', {
          count: data.record,
          formattedCount: data.record.toLocaleString(),
        });
      if (data?.reason === 'authorization_lost') {
        toast.warning(
          t('actions.resetInterrupted', {
            records: data.record,
            fields: data.field,
            views: data.view,
          })
        );
        return;
      }
      toast.success(t('actions.resetSucceed'), { description });
    },
  });

  return (
    <Fragment>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex h-[90%] max-w-4xl flex-col gap-0 p-0">
          <DialogHeader className="flex flex-row items-center justify-between gap-x-2 space-y-0 border-b p-4">
            <DialogTitle className="flex items-center">{t('table:tableTrash.title')}</DialogTitle>
            {hasResetPermission && (
              <Button
                size="sm"
                className="me-8"
                variant="outline"
                onClick={() => setConfirmVisible(true)}
              >
                <Clean className="size-4 shrink-0" />
                {t('trash.resetTrash')}
              </Button>
            )}
          </DialogHeader>
          <TableTrash tableId={tableId} />
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={isConfirmVisible}
        onOpenChange={setConfirmVisible}
        title={t('trash.resetTrashConfirm')}
        cancelText={t('actions.cancel')}
        confirmText={t('actions.confirm')}
        onCancel={() => setConfirmVisible(false)}
        onConfirm={() => {
          setConfirmVisible(false);
          mutateResetTrash(generateOperationId());
        }}
      />
    </Fragment>
  );
};
