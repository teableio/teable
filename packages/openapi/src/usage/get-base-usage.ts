import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';
import type { IUsageQuery, IUsageVo } from './get-space-usage';
import { usageQuerySchema, usageVoSchema } from './get-space-usage';

export const GET_BASE_USAGE = '/base/{baseId}/usage';

export const GetBaseUsageRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_BASE_USAGE,
  title: 'Get project usage',
  description: 'Get usage information for the project',
  request: {
    params: z.object({
      baseId: z.string(),
    }),
    query: usageQuerySchema,
  },
  responses: {
    200: {
      description: 'Returns usage information for the project.',
      content: {
        'application/json': {
          schema: usageVoSchema,
        },
      },
    },
  },
  tags: ['usage'],
});

export const getBaseUsage = async (baseId: string, query?: IUsageQuery) => {
  return axios.get<IUsageVo>(urlBuilder(GET_BASE_USAGE, { baseId }), { params: query });
};
