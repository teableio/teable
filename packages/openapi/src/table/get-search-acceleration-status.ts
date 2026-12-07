import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';

export const GET_TABLE_SEARCH_ACCELERATION_STATUS =
  '/base/{baseId}/table/{tableId}/search-acceleration-status';
export const GET_SHARE_SEARCH_ACCELERATION_STATUS = '/share/{shareId}/search-acceleration-status';
const GET_TABLE_SEARCH_ADMISSION = '/base/{baseId}/table/{tableId}/search-admission';
const GET_SHARE_SEARCH_ADMISSION = '/share/{shareId}/search-admission';

const shareSearchAdmissionSchema = z.object({ required: z.boolean() });
const tableSearchAdmissionSchema = shareSearchAdmissionSchema.extend({ applicable: z.boolean() });
export type ITableSearchAdmissionVo = z.infer<typeof tableSearchAdmissionSchema>;
export type IShareSearchAdmissionVo = z.infer<typeof shareSearchAdmissionSchema>;

export const GetTableSearchAdmissionRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_TABLE_SEARCH_ADMISSION,
  summary: 'Preview search availability for an authorized table reader',
  request: { params: z.object({ baseId: z.string(), tableId: z.string() }) },
  responses: {
    200: {
      description: 'Current grid search admission decision',
      content: { 'application/json': { schema: tableSearchAdmissionSchema } },
    },
  },
  tags: ['table'],
});
export const GetShareSearchAdmissionRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_SHARE_SEARCH_ADMISSION,
  summary: 'Preview search availability for a shared view',
  request: { params: z.object({ shareId: z.string() }) },
  responses: {
    200: {
      description: 'Whether a search available to this visitor would require acceleration',
      content: { 'application/json': { schema: shareSearchAdmissionSchema } },
    },
  },
  tags: ['share'],
});
export const getTableSearchAdmission = (baseId: string, tableId: string) =>
  axios.get<ITableSearchAdmissionVo>(urlBuilder(GET_TABLE_SEARCH_ADMISSION, { baseId, tableId }));
export const getShareSearchAdmission = (shareId: string) =>
  axios.get<IShareSearchAdmissionVo>(urlBuilder(GET_SHARE_SEARCH_ADMISSION, { shareId }));

/**
 * Tables at or above this row count need search acceleration; below it, acceleration stays
 * free and is not offered. This is a product rule, kept separate from the UI-only
 * `RecommendedIndexRow` hint so retuning that suggestion cannot move the threshold.
 */
export const SEARCH_ACCELERATION_ROW_THRESHOLD = 10_000;

export const tableSearchAccelerationStatusSchema = z.object({
  tableId: z.string(),
  intentState: z.enum(['disabled', 'preparing', 'enabled', 'disabling', 'failed']),
  /** Physical snapshot availability, independent of product intent and query routing. */
  serving: z.boolean(),
  /** Omitted when the caller's field visibility is restricted. */
  coveredFieldIds: z.array(z.string()).optional(),
  uncoveredFieldIds: z.array(z.string()).optional(),
});
export type ITableSearchAccelerationStatusVo = z.infer<typeof tableSearchAccelerationStatusSchema>;

export const shareSearchAccelerationStatusSchema = z.object({
  /** A physical snapshot serves at least one field this share may read, using the same
   * visibility policy that scopes share search. It does not imply every visible field is
   * covered, nor that ordinary search is unavailable when false. */
  accelerationServing: z.boolean(),
});
export type IShareSearchAccelerationStatusVo = z.infer<typeof shareSearchAccelerationStatusSchema>;

export const GetTableSearchAccelerationStatusRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_TABLE_SEARCH_ACCELERATION_STATUS,
  summary: 'Get search acceleration status for a table',
  request: {
    params: z.object({ baseId: z.string(), tableId: z.string() }),
    query: z.object({ projection: z.literal('summary').optional() }),
  },
  responses: {
    200: {
      description: 'Search acceleration status',
      content: { 'application/json': { schema: tableSearchAccelerationStatusSchema } },
    },
  },
  tags: ['table'],
});
export const GetShareSearchAccelerationStatusRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_SHARE_SEARCH_ACCELERATION_STATUS,
  summary: 'Get search acceleration availability for a shared view',
  request: { params: z.object({ shareId: z.string() }) },
  responses: {
    200: {
      description: 'Shared view search acceleration status',
      content: { 'application/json': { schema: shareSearchAccelerationStatusSchema } },
    },
  },
  tags: ['share'],
});
export const getTableSearchAccelerationStatus = (
  baseId: string,
  tableId: string,
  projection?: 'summary'
) =>
  axios.get<ITableSearchAccelerationStatusVo>(
    urlBuilder(GET_TABLE_SEARCH_ACCELERATION_STATUS, { baseId, tableId }),
    { params: { projection } }
  );
export const getShareSearchAccelerationStatus = (shareId: string) =>
  axios.get<IShareSearchAccelerationStatusVo>(
    urlBuilder(GET_SHARE_SEARCH_ACCELERATION_STATUS, { shareId })
  );
