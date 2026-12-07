import { AlertTriangle, Check } from '@teable/icons';
import type { DeviceAppGetVo } from '@teable/openapi';
import type { IUser } from '@teable/sdk/context';
import { Button } from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { TeableLogo } from '@/components/TeableLogo';
import { UserAvatar } from '@/features/app/components/user/UserAvatar';
import { oauthAppConfig } from '@/features/i18n/oauth-app.config';

/**
 * Approval card of the device flow for a first-party app with a plain summary (the teable-next
 * CLI), which the link the app prints opens with the code in it: one screen and one click.
 * Instead of a scope list it says in plain words what the app will be able to do and as whom,
 * shows the code to compare with what the app showed, and warns against a link someone else
 * sent, since a link that carries the code is what device-code phishing sends.
 */
export const DeviceSummaryCard = ({
  app,
  summary,
  userCode,
  user,
  isPending,
  onDecide,
}: {
  app: DeviceAppGetVo;
  summary: NonNullable<DeviceAppGetVo['summary']>;
  userCode: string;
  user: IUser;
  isPending: boolean;
  onDecide: (approve: boolean) => void;
}) => {
  const { t } = useTranslation(oauthAppConfig.i18nNamespaces);
  const abilities = ['ability1', 'ability2', 'ability3'] as const;

  return (
    <div className="h-screen w-full overflow-auto px-4">
      <div className="mx-auto my-8 w-full min-w-72 max-w-[520px] rounded-xl border bg-card p-8 shadow-sm sm:px-10">
        <div className="flex flex-col items-center gap-4 text-center">
          <TeableLogo className="size-10" />
          <h1 className="text-xl font-semibold tracking-tight">
            {t('oauth:deviceSummary.title', { name: app.name })}
          </h1>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <UserAvatar user={user} className="size-6" />
            <span className="font-medium text-foreground">{user.name}</span>
            {user.email && <span>{user.email}</span>}
          </div>
        </div>

        <div className="mt-6 space-y-2.5">
          <p className="text-sm text-muted-foreground">{t('oauth:deviceSummary.capabilities')}</p>
          <ul className="divide-y rounded-lg border">
            {abilities.map((key) => (
              <li key={key} className="flex items-start gap-3 px-4 py-3 text-sm leading-5">
                <Check className="mt-0.5 size-4 shrink-0 text-primary" />
                <span>{t(`oauth:deviceSummary.${summary}.${key}`)}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="mt-4 flex items-center justify-between gap-4 rounded-lg border bg-muted/40 px-4 py-3">
          <div className="min-w-0">
            <div className="text-xs text-muted-foreground">
              {t('oauth:deviceSummary.codeLabel')}
            </div>
            <div className="text-xs text-muted-foreground">
              {t(`oauth:deviceSummary.${summary}.codeHint`)}
            </div>
          </div>
          <div className="shrink-0 font-mono text-xl font-semibold tracking-[0.2em]">
            {userCode}
          </div>
        </div>

        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <p>{t(`oauth:deviceSummary.${summary}.warning`)}</p>
        </div>

        <div className="mt-6 flex items-center gap-3">
          <Button
            variant="outline"
            className="h-10 flex-1"
            disabled={isPending}
            onClick={() => onDecide(false)}
          >
            {t('common:actions.cancel')}
          </Button>
          <Button className="h-10 flex-1" disabled={isPending} onClick={() => onDecide(true)}>
            {t('oauth:deviceSummary.allow')}
          </Button>
        </div>
        <p className="mt-4 text-center text-xs text-muted-foreground">
          {t('oauth:deviceSummary.revoke')}
        </p>
      </div>
    </div>
  );
};
