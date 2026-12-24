import { useQuery } from '@tanstack/react-query';
import type { IUserCellValue } from '@teable/core';
import { FieldType } from '@teable/core';
import { getShareViewCollaborators, getUserCollaborators } from '@teable/openapi';
import type { ForwardRefRenderFunction } from 'react';
import React, { forwardRef, useContext, useState } from 'react';
import { ReactQueryKeys } from '../../../config';
import { useTranslation } from '../../../context/app/i18n';
import { ShareViewContext } from '../../../context/table/ShareViewContext';
import { useBaseId } from '../../../hooks';
import type { ICellEditor, ICellEditorContext } from '../type';
import type { IUserEditorRef } from './EditorBase';
import { UserEditorBase } from './EditorBase';

export interface IUserEditorMainProps extends ICellEditor<IUserCellValue | IUserCellValue[]> {
  isMultiple?: boolean;
  includeMe?: boolean;
  projectOnly?: boolean;
  onChange?: (value?: IUserCellValue | IUserCellValue[]) => void;
  onSearch?: (value: string) => void;
  style?: React.CSSProperties;
  className?: string;
  initialSearch?: string;
}

const DefaultDataWrapper = forwardRef<IUserEditorRef, IUserEditorMainProps>((props, ref) => {
  const { t } = useTranslation();
  const baseId = useBaseId();
  const { shareId } = useContext(ShareViewContext);
  const [search, setSearch] = useState('');
  const shareQuery = useQuery({
    queryKey: ReactQueryKeys.shareViewCollaborators(shareId as string, { search }),
    queryFn: ({ queryKey }) =>
      getShareViewCollaborators(queryKey[1], queryKey[2]).then((res) => res.data),
    enabled: Boolean(shareId),
  });
  const baseQuery = useQuery({
    queryKey: ReactQueryKeys.baseCollaboratorListUser(baseId as string, {
      search,
      scope: props.projectOnly ? undefined : 'userField',
    }),
    queryFn: ({ queryKey }) =>
      getUserCollaborators(queryKey[1], queryKey[2]).then((res) => res.data),
    enabled: !shareId && Boolean(baseId),
  });

  const isLoading = shareId ? shareQuery.isLoading : baseQuery.isLoading;
  const users = shareId
    ? shareQuery.data
    : baseQuery.data?.users?.map((item) => ({
        userId: item.id,
        userName: item.name,
        email: item.email,
        avatar: item.avatar,
      }));

  const collaborators = props.includeMe
    ? [{ userId: 'me', userName: t('filter.currentUser'), email: '' }, ...(users || [])]
    : users;

  return (
    <UserEditorBase
      {...props}
      collaborators={collaborators}
      isLoading={isLoading}
      ref={ref}
      onSearch={setSearch}
    />
  );
});

DefaultDataWrapper.displayName = 'UserDefaultDataWrapper';

const ContextDataWrapper = forwardRef<
  IUserEditorRef,
  IUserEditorMainProps & {
    contextData: ICellEditorContext[FieldType.User];
  }
>((props, ref) => {
  const { isLoading, data, onSearch } = props.contextData;
  return (
    <UserEditorBase
      {...props}
      collaborators={data}
      isLoading={isLoading}
      ref={ref}
      onSearch={onSearch}
    />
  );
});

ContextDataWrapper.displayName = 'UserContextDataWrapper';

const UserEditorMainBase: ForwardRefRenderFunction<IUserEditorRef, IUserEditorMainProps> = (
  props,
  ref
) => {
  const contextData = props.context?.[FieldType.User];

  if (contextData) {
    return <ContextDataWrapper {...props} contextData={contextData} ref={ref} />;
  }
  return <DefaultDataWrapper {...props} ref={ref} />;
};

export const UserEditorMain = forwardRef(UserEditorMainBase);
