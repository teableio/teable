import { getUserCollaborators } from '@teable/openapi';
import { chunk } from 'lodash';

// Selected users can be outside the current search page. Resolve them under the same scope.
export const getUserFieldSelections = async (baseId: string, ids: string[]) => {
  const pages = await Promise.all(
    chunk([...new Set(ids)], 100).map(async (userIds) => {
      const { data } = await getUserCollaborators(baseId, {
        scope: 'userField',
        includeSystem: true,
        userIds,
        take: userIds.length,
      });
      return data.users;
    })
  );
  return pages.flat();
};
