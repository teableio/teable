import { useQuery } from '@tanstack/react-query';
import type { IItemBaseCollaboratorUser } from '@teable/openapi';
import { getUserCollaborators } from '@teable/openapi';
import { useMemo, useState } from 'react';
import { ReactQueryKeys } from '../config';
import { useBaseId } from './use-base-id';

const COLLABORATOR_SEARCH_TAKE = 100;

// Minimal user shape selected ids resolve from — IUserMapVo entries and collaborator
// items both satisfy it.
interface ICollaboratorFilterUser {
  id: string;
  name: string;
  email?: string | null;
  avatar?: string | null;
}

// Base collaborator candidates for a filter dropdown with server-side search;
// already-selected users stay resolvable from `userMap` after the search narrows
// the candidate list.
export const useCollaboratorFilterUsers = (props: {
  selectedIds: string[];
  userMap: Record<string, ICollaboratorFilterUser>;
  lookupUserId?: string;
}) => {
  const { selectedIds, userMap, lookupUserId } = props;
  const baseId = useBaseId();
  const [userSearch, setUserSearch] = useState('');

  const page = { includeSystem: true, skip: 0, take: COLLABORATOR_SEARCH_TAKE };
  const { data: firstPage } = useQuery({
    queryKey: ReactQueryKeys.baseCollaboratorListUser(baseId as string, { ...page, search: '' }),
    queryFn: ({ queryKey }) =>
      getUserCollaborators(queryKey[1], queryKey[2]).then((res) => res.data),
    enabled: Boolean(baseId && !userSearch),
  });
  const { data: searchPage } = useQuery({
    queryKey: ReactQueryKeys.baseCollaboratorListUser(baseId as string, {
      ...page,
      search: userSearch,
    }),
    queryFn: ({ queryKey }) =>
      getUserCollaborators(queryKey[1], queryKey[2]).then((res) => res.data),
    enabled: Boolean(baseId && userSearch),
  });
  const collaboratorsData = userSearch ? searchPage : firstPage;

  const users = useMemo<IItemBaseCollaboratorUser[]>(() => {
    const map = new Map<string, IItemBaseCollaboratorUser>();
    selectedIds.forEach((id) => {
      const user = userMap[id];
      if (user) {
        map.set(id, { ...user, role: '', email: user.email ?? '' } as IItemBaseCollaboratorUser);
      }
    });
    collaboratorsData?.users.forEach((user) => map.set(user.id, user));
    return Array.from(map.values());
  }, [selectedIds, userMap, collaboratorsData?.users]);

  // Modifier searches must not replace the creator while results load or fail.
  const listed = lookupUserId
    ? firstPage?.users.find((user) => user.id === lookupUserId)
    : undefined;
  const { data: lookup } = useQuery({
    queryKey: ReactQueryKeys.baseCollaboratorListUser(baseId as string, {
      includeSystem: true,
      userIds: lookupUserId ? [lookupUserId] : undefined,
      take: 1,
    }),
    queryFn: ({ queryKey }) =>
      getUserCollaborators(queryKey[1], queryKey[2]).then((res) => res.data),
    enabled: Boolean(
      baseId && lookupUserId && !listed && firstPage && firstPage.total > firstPage.users.length
    ),
  });
  const lookupUser = listed ?? lookup?.users.find((user) => user.id === lookupUserId);
  return { users, setUserSearch, lookupUser };
};
