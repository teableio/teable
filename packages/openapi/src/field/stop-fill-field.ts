import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { IdPrefix } from '@teable/core';
import type { AxiosResponse } from 'axios';
import { z } from 'zod';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';

export const STOP_FILL_FIELD = '/table/{tableId}/field/{fieldId}/stop-fill';

export const stopFillFieldQuerySchema = z.object({
  taskId: z.string().startsWith(IdPrefix.Task).optional(),
});

export const StopFillFieldRoute: RouteConfig = registerRoute({
  method: 'post',
  path: STOP_FILL_FIELD,
  summary: 'Stop auto-fill a field by AI',
  description: 'Stop auto-fill a field by AI',
  request: {
    params: z.object({
      tableId: z.string(),
      fieldId: z.string(),
    }),
    query: stopFillFieldQuerySchema,
  },
  responses: {
    200: {
      description: 'Stop auto-fill a field by AI successfully',
    },
  },
  tags: ['field'],
});

export async function stopFillField(
  tableId: string,
  fieldId: string,
  taskId?: string
): Promise<AxiosResponse<null>> {
  return axios.post<null>(urlBuilder(STOP_FILL_FIELD, { tableId, fieldId }), undefined, {
    params: { taskId },
  });
}
