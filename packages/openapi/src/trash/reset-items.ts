import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../axios';
import { registerRoute } from '../utils';
import { z } from '../zod';
import { trashItemsRoSchema } from './get-items';

export const RESET_TRASH_ITEMS = '/trash/reset-items';

export const resetTrashItemsRoSchema = trashItemsRoSchema;

export type IResetTrashItemsRo = z.infer<typeof resetTrashItemsRoSchema>;

const resetTableTrashCountsSchema = z.object({
  view: z.number().int().nonnegative(),
  field: z.number().int().nonnegative(),
  record: z.number().int().nonnegative(),
  reason: z.literal('authorization_lost').optional(),
});

export type IResetTableTrashCounts = z.infer<typeof resetTableTrashCountsSchema>;

export const ResetTrashItemsRoute: RouteConfig = registerRoute({
  method: 'delete',
  path: RESET_TRASH_ITEMS,
  title: 'Clear project or table trash',
  description: 'Clear trash items for the specified project or table.',
  request: {
    query: resetTrashItemsRoSchema,
  },
  responses: {
    200: {
      description: 'Reset successfully',
      content: { 'application/json': { schema: resetTableTrashCountsSchema.optional() } },
    },
  },
  tags: ['base'],
});

export const resetTrashItems = async (resetTrashItemsRo: IResetTrashItemsRo, actionId?: string) =>
  axios.delete<IResetTableTrashCounts | undefined>(RESET_TRASH_ITEMS, {
    params: resetTrashItemsRo,
    headers: actionId ? { 'Idempotency-Key': actionId } : undefined,
  });
