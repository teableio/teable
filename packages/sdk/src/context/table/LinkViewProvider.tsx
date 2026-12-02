import { useQuery } from '@tanstack/react-query';
import { getShareView } from '@teable/openapi';
import { map } from 'lodash';
import React, { useContext, useMemo } from 'react';
import { ReactQueryKeys } from '../../config/react-query-keys';
import { useFields } from '../../hooks';
import { createFieldInstance } from '../../model';
import { addQueryParamsToWebSocketUrl } from '../../utils/urlParams';
import { AnchorContext } from '../anchor/AnchorContext';
import { AppContext } from '../app/AppContext';
import { ConnectionProvider } from '../app/ConnectionProvider';
import { getWsPath } from '../app/useConnection';
import { FieldContext } from '../field';
import { SearchProvider } from '../query';
import { RecordProvider } from '../record';
import { TablePermissionContext, TablePermissionContextDefaultValue } from '../table-permission';
import { ShareViewContext } from './ShareViewContext';

export interface ILinkViewProvider {
  linkFieldId: string;
  linkBaseId?: string;
  fallback?: React.ReactNode;
  // Rendered instead of `fallback` when the link view is refused or fails to load.
  errorFallback?: (error: unknown) => React.ReactNode;
  children: React.ReactNode;
}

const ReadonlyFieldsPermissionProvider = ({ children }: { children: React.ReactNode }) => {
  const fields = useFields({ withHidden: true, withDenied: true });
  const fieldIds = map(fields, 'id');

  const value = useMemo(() => {
    return {
      ...TablePermissionContextDefaultValue,
      fields: {
        'field|read': true,
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(fieldIds)]);

  return (
    <TablePermissionContext.Provider value={value}>{children}</TablePermissionContext.Provider>
  );
};

export const LinkViewProvider: React.FC<ILinkViewProvider> = ({
  linkFieldId,
  linkBaseId,
  children,
  fallback,
  errorFallback,
}) => {
  const parentAppContext = useContext(AppContext);
  const {
    data: shareData,
    isLoading,
    error,
  } = useQuery({
    queryKey: ReactQueryKeys.shareView(linkFieldId),
    enabled: Boolean(linkFieldId),
    queryFn: () => getShareView(linkFieldId).then(({ data }) => data),
  });

  // Inside a project share the link view is read as that share's visitor, so its connection
  // names the share as the page's own connection does.
  const baseShareId = parentAppContext?.baseShareId;
  const wsPath = useMemo(() => {
    if (typeof window === 'undefined') return undefined;
    return addQueryParamsToWebSocketUrl(getWsPath(), {
      shareId: linkFieldId,
      ...(baseShareId ? { baseShareId } : {}),
    });
  }, [linkFieldId, baseShareId]);

  const appContextValue = useMemo(
    () => ({ ...parentAppContext, shareId: linkFieldId }) as typeof parentAppContext,
    [parentAppContext, linkFieldId]
  );

  const fieldContextValue = useMemo(
    () => ({ fields: (shareData?.fields ?? []).map((field) => createFieldInstance(field)) }),
    [shareData?.fields]
  );

  if (error && errorFallback) {
    return <>{errorFallback(error)}</>;
  }

  if (isLoading || !linkFieldId || !shareData) {
    return <>{fallback}</>;
  }

  const { tableId, viewId } = shareData;
  return (
    <AppContext.Provider value={appContextValue}>
      <ConnectionProvider wsPath={wsPath}>
        <ShareViewContext.Provider value={shareData}>
          <AnchorContext.Provider value={{ baseId: linkBaseId, tableId, viewId }}>
            <SearchProvider>
              {fieldContextValue.fields.length ? (
                <FieldContext.Provider value={fieldContextValue}>
                  <ReadonlyFieldsPermissionProvider>
                    <RecordProvider>{children}</RecordProvider>
                  </ReadonlyFieldsPermissionProvider>
                </FieldContext.Provider>
              ) : (
                fallback
              )}
            </SearchProvider>
          </AnchorContext.Provider>
        </ShareViewContext.Provider>
      </ConnectionProvider>
    </AppContext.Provider>
  );
};
