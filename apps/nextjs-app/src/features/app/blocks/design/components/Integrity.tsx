import { useBase, useTables } from '@teable/sdk/hooks';
import { useSearchParams } from 'next/navigation';
import { useTranslation } from 'next-i18next';
import { getBaseDisplayName } from '@/features/app/utils/base-name';
import { IntegrityV2Dialog } from './IntegrityV2Dialog';

export const IntegrityButton = () => {
  const base = useBase();
  const tables = useTables();
  const { t } = useTranslation('common');
  const searchParams = useSearchParams();
  const tableId = searchParams.get('tableId') || undefined;
  const emptyStringTableId = tables.find((table) => table.id === tableId)?.id ?? null;

  return (
    <IntegrityV2Dialog
      baseId={base.id}
      baseName={getBaseDisplayName(base.name, t)}
      emptyStringTableId={emptyStringTableId}
    />
  );
};
