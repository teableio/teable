import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';

export const SET_TABLE_SEARCH_ACCELERATION = '/base/{baseId}/table/{tableId}/search-acceleration';
export const SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED =
  'search_acceleration_large_table_confirmation_required';
export const SEARCH_ACCELERATION_QUOTA_EXCEEDED = 'quota_exceeded';

const quotaPreviewPath = `${SET_TABLE_SEARCH_ACCELERATION}/quota-preview`;
const quotaPreviewSchema = z.object({
  quota: z.object({ current: z.number(), increment: z.number(), limit: z.number() }).nullable(),
});
export type ITableSearchAccelerationQuotaPreviewVo = z.infer<typeof quotaPreviewSchema>;

export const GetTableSearchAccelerationQuotaPreviewRoute: RouteConfig = registerRoute({
  method: 'get',
  path: quotaPreviewPath,
  summary: 'Preview the enable-time space row quota for a search acceleration manager',
  request: { params: z.object({ baseId: z.string(), tableId: z.string() }) },
  responses: {
    200: {
      description: 'Current projected impact, or null when no enable-time quota applies',
      content: { 'application/json': { schema: quotaPreviewSchema } },
    },
    503: { description: 'Required quota observations are unavailable' },
  },
  tags: ['table'],
});
export const getTableSearchAccelerationQuotaPreview = (baseId: string, tableId: string) =>
  axios.get<ITableSearchAccelerationQuotaPreviewVo>(
    urlBuilder(quotaPreviewPath, { baseId, tableId })
  );

export const tableSearchAccelerationSwitchRoSchema = z.object({
  enabled: z.boolean(),
  confirmLargeTable: z.boolean().optional(),
});
export type ITableSearchAccelerationSwitchRo = z.infer<
  typeof tableSearchAccelerationSwitchRoSchema
>;

export const tableSearchAccelerationSwitchVoSchema = z.object({
  intentState: z.enum(['disabled', 'preparing', 'enabled', 'disabling', 'failed']),
});
export type ITableSearchAccelerationSwitchVo = z.infer<
  typeof tableSearchAccelerationSwitchVoSchema
>;

export const SetTableSearchAccelerationRoute: RouteConfig = registerRoute({
  method: 'put',
  path: SET_TABLE_SEARCH_ACCELERATION,
  summary: 'Enable or disable table search acceleration',
  description:
    'Requires the table|update permission and the owner or creator role in the target space. Enabling tables with at least 50,000 records requires confirmation.',
  request: {
    params: z.object({ baseId: z.string(), tableId: z.string() }),
    body: {
      content: { 'application/json': { schema: tableSearchAccelerationSwitchRoSchema } },
    },
  },
  responses: {
    200: {
      description: 'Current search acceleration intent',
      content: { 'application/json': { schema: tableSearchAccelerationSwitchVoSchema } },
    },
    402: { description: 'Cloud enable-time row quota exceeded (reason: quota_exceeded)' },
    503: { description: 'Search acceleration or its required quota observation is unavailable' },
  },
  tags: ['table'],
});

export const setTableSearchAcceleration = (
  baseId: string,
  tableId: string,
  body: ITableSearchAccelerationSwitchRo
) =>
  axios.put<ITableSearchAccelerationSwitchVo>(
    urlBuilder(SET_TABLE_SEARCH_ACCELERATION, { baseId, tableId }),
    body
  );
