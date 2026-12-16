import { Plus } from '@teable/icons';
import { useBasePermission } from '@teable/sdk/hooks';
import { useTheme } from '@teable/ui-lib';
import { Button } from '@teable/ui-lib/shadcn';
import Image from 'next/image';
import { useTranslation } from 'next-i18next';
import { dashboardConfig } from '@/features/i18n/dashboard.config';
import { useSetting } from '../hooks/useSetting';
import { CreateDashboardDialog } from './components/CreateDashboardDialog';

export const EmptyDashboard = () => {
  const { t } = useTranslation(dashboardConfig.i18nNamespaces);

  const basePermissions = useBasePermission();
  const { disallowDashboard } = useSetting();
  const canCreate = Boolean(basePermissions?.['base|update'] && !disallowDashboard);
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';

  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 px-20">
      <Image
        src={
          isDark
            ? '/images/layout/empty-dashboard-dark.png'
            : '/images/layout/empty-dashboard-light.png'
        }
        alt="Empty dashboard"
        width={240}
        height={240}
        className="mb-6"
      />
      <div className="text-center">
        <h3 className="mb-3 text-xl font-semibold text-foreground">{t('dashboard:empty.title')}</h3>
        <p className="mb-6 max-w-md text-sm text-muted-foreground">
          {t('dashboard:empty.description')}
        </p>
        {canCreate && (
          <CreateDashboardDialog>
            <Button size="lg" className="px-8">
              <Plus className="size-4 shrink-0" /> {t('dashboard:empty.create')}
            </Button>
          </CreateDashboardDialog>
        )}
      </div>
    </div>
  );
};
