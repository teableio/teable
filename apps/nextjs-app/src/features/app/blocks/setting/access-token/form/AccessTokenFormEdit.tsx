import { useQuery } from '@tanstack/react-query';
import { HttpErrorCode, type IHttpError } from '@teable/core';
import { getAccessToken } from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { Skeleton } from '@teable/ui-lib/shadcn';
import { useTranslation } from 'next-i18next';
import { personalAccessTokenConfig } from '@/features/i18n/personal-access-token.config';
import type { IAccessTokenForm } from './AccessTokenForm';
import { AccessTokenForm } from './AccessTokenForm';

interface IAccessTokenFormEditProps extends IAccessTokenForm<'edit'> {
  accessTokenId: string;
}

export const AccessTokenFormEdit = (props: IAccessTokenFormEditProps) => {
  const { accessTokenId, ...restProps } = props;
  const { t } = useTranslation(personalAccessTokenConfig.i18nNamespaces);
  const {
    data: accessTokenData,
    isLoading,
    error,
  } = useQuery({
    queryKey: ReactQueryKeys.personAccessToken(accessTokenId),
    queryFn: () => getAccessToken(accessTokenId).then((data) => data.data),
  });
  if (isLoading) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  }
  // No toast says so for a read, and an empty form would look like one to fill in
  if ((error as IHttpError | null)?.code === HttpErrorCode.NOT_FOUND) {
    return <p className="text-sm text-muted-foreground">{t('sdk:httpErrors.notFound')}</p>;
  }
  return <AccessTokenForm {...restProps} id={accessTokenId} defaultData={accessTokenData} />;
};
