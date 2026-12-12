import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { roleSchema } from '@teable/core';
import { axios } from '../axios';
import { CollaboratorType } from '../space/types';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';

export const GET_BASE = '/base/{baseId}';

/**
 * Where a project runs when not on this platform: `next` is teable-next, which keeps the project's
 * data and its apps and serves it at `/projects/:baseId` on this host.
 */
export const BASE_RUNTIME_NEXT = 'next' as const;

export const baseRuntimeSchema = z.literal(BASE_RUNTIME_NEXT);

/** A stored `base.runtime`, as the API reports it. */
export const toBaseRuntime = (
  value: string | null | undefined
): typeof BASE_RUNTIME_NEXT | undefined =>
  value === BASE_RUNTIME_NEXT ? BASE_RUNTIME_NEXT : undefined;

/** Where a teable-next project opens: its page in teable-next's builder, on this host. */
export const teableNextProjectUrl = (baseId: string) => `/projects/${encodeURIComponent(baseId)}`;

export const v2ReasonSchema = z.enum([
  'env_force_v2_all',
  'config_force_v2_all',
  'new_base',
  'native_only',
  'header_override',
  'space_feature',
  'unsupported_feature',
  'undo_redo_engine',
  'disabled',
  'feature_not_enabled',
  'no_feature',
]);

export const baseV2StatusSchema = z.object({
  useV2: z.boolean(),
  reason: v2ReasonSchema,
});

export const getBaseItemSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  spaceId: z.string(),
  icon: z.string().nullable(),
  role: roleSchema,
  collaboratorType: z.enum(CollaboratorType).optional(),
  restrictedAuthority: z.boolean().optional(),
  enabledAuthority: z.boolean().optional(),
  lastModifiedTime: z.string().nullable().optional(),
  createdTime: z.string().nullable().optional(),
  createdBy: z.string(),
  /** The caller's own position for this base; only with `orderBy=personal` and once saved. */
  personalOrder: z.number().optional(),
  template: z
    .object({
      id: z.string(),
      headers: z.string(),
    })
    .optional(),
  createdUser: z
    .object({
      id: z.string(),
      name: z.string(),
      avatar: z.string().nullable().optional(),
    })
    .optional(),
  isCanary: z.boolean().optional(),
  v2Status: baseV2StatusSchema.optional(),
  isShared: z.boolean().optional(),
  runtime: baseRuntimeSchema.optional(),
});

export const getBaseVoSchema = getBaseItemSchema.extend({
  searchAccelerationSwitchEnabled: z.boolean().optional(),
});

export type IBaseV2StatusVo = z.infer<typeof baseV2StatusSchema>;
export type IGetBaseVo = z.infer<typeof getBaseVoSchema>;

export const GetBaseRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_BASE,
  title: 'Get project',
  description: 'Retrieve a project by its ID.',
  request: {
    params: z.object({
      baseId: z.string(),
    }),
  },
  responses: {
    200: {
      description: 'Returns information about a project.',
      content: {
        'application/json': {
          schema: getBaseVoSchema,
        },
      },
    },
  },
  tags: ['base'],
});

export const getBaseById = async (baseId: string) => {
  return axios.get<IGetBaseVo>(
    urlBuilder(GET_BASE, {
      baseId,
    })
  );
};
