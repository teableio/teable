import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../axios';
import { registerRoute } from '../utils';
import { z } from '../zod';
import { baseRuntimeSchema } from './get';

export const CREATE_BASE = '/base';

export const createBaseRoSchema = z.object({
  spaceId: z.string(),
  name: z.string().optional(),
  icon: z.string().optional(),
  /** Refuse a stale China creation intent before creating an ordinary base. */
  nextSite: z.literal('cn').optional(),
});

export type ICreateBaseRo = z.infer<typeof createBaseRoSchema>;

export const createBaseVoSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  spaceId: z.string(),
  runtime: baseRuntimeSchema.optional(),
});

export type ICreateBaseVo = z.infer<typeof createBaseVoSchema>;

export const CreateBaseRoute: RouteConfig = registerRoute({
  method: 'post',
  path: CREATE_BASE,
  title: 'Create project',
  description: 'Create a project in the specified space.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: createBaseRoSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Returns information about a successfully created project.',
      content: {
        'application/json': {
          schema: createBaseVoSchema,
        },
      },
    },
  },
  tags: ['base'],
});

export const createBase = async (createBaseRo: ICreateBaseRo) => {
  return axios.post<ICreateBaseVo>(CREATE_BASE, createBaseRo);
};
