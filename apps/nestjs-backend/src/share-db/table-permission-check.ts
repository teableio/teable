import type { PrismaService } from '@teable/db-main-prisma';
import {
  BASE_SHARE_ID_HEADER,
  createAxios,
  GET_TABLE_PERMISSION,
  IS_TEMPLATE_HEADER,
  type ITablePermissionVo,
  urlBuilder,
} from '@teable/openapi';

/** Whether the connection of this ShareDB agent has a permission on a table. */
export type IHasTablePermission = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any,
  tableId: string
) => Promise<boolean>;

const PERMISSION_TTL_MS = 60_000;

/**
 * Asks the table permission route as the connection itself (its session cookie, base share or
 * template header), so roles, the authority matrix and share visits answer as they do over REST.
 * Cached per connection and table for a minute: what this is asked for is rare, and a role change
 * shows up in the next REST read anyway.
 */
export const createTablePermissionCheck = (
  prismaService: PrismaService,
  isAllowed: (permission: ITablePermissionVo) => boolean | undefined
): IHasTablePermission => {
  const axios = createAxios();
  axios.interceptors.request.use((config) => {
    config.baseURL = `http://localhost:${process.env.PORT}/api`;
    return config;
  });
  const answers = new WeakMap<object, Map<string, { at: number; allowed: Promise<boolean> }>>();
  return async (agent, tableId) => {
    const custom = agent?.custom ?? {};
    const cache = answers.get(custom) ?? new Map();
    answers.set(custom, cache);
    const hit = cache.get(tableId);
    if (hit && Date.now() - hit.at < PERMISSION_TTL_MS) return hit.allowed;

    const allowed = (async () => {
      const { cookie, baseShareId, templateHeader } = custom;
      if (!cookie && !baseShareId && !templateHeader) return false;
      const table = await prismaService.tableMeta.findFirst({
        where: { id: tableId, deletedTime: null },
        select: { baseId: true },
      });
      if (!table) return false;
      const res = await axios.get<ITablePermissionVo>(
        urlBuilder(GET_TABLE_PERMISSION, { baseId: table.baseId, tableId }),
        {
          headers: {
            cookie,
            ...(baseShareId ? { [BASE_SHARE_ID_HEADER]: baseShareId } : {}),
            ...(templateHeader ? { [IS_TEMPLATE_HEADER]: templateHeader } : {}),
          },
        }
      );
      return Boolean(isAllowed(res.data));
    })().catch(() => false);
    cache.set(tableId, { at: Date.now(), allowed });
    return allowed;
  };
};
