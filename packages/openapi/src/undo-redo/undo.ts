import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { localizationSchema } from '@teable/core';
import type { AxiosResponse } from 'axios';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';

export const OPERATION_UNDO = '/table/{tableId}/undo-redo/undo';

const recordCount = z.number().int().nonnegative();

export const recordRestoreCountsSchema = z.object({
  requested: recordCount,
  restored: recordCount,
  permanentlyCleared: recordCount,
  alreadyPresent: recordCount,
  unknown: recordCount,
  unprocessed: recordCount.optional(),
});

export const undoDoneStatusSchema = z.enum(['fulfilled', 'partial', 'unavailable', 'empty']);

export const undoVoSchema = z.object({
  status: z.union([undoDoneStatusSchema, z.literal('failed')]),
  recordRestore: recordRestoreCountsSchema.optional(),
  interruption: z.enum(['authorization_lost', 'history_unavailable', 'worker_lost']).optional(),
  errorMessage: z.string().optional(),
  errorCode: z.string().optional(),
  // Translation of `errorMessage` in the frontend `sdk` namespace, when the failure carries one.
  errorLocalization: localizationSchema.optional(),
});

export type IUndoVo = z.infer<typeof undoVoSchema>;

export const UndoRoute: RouteConfig = registerRoute({
  method: 'post',
  path: OPERATION_UNDO,
  description: 'Undo the last operation',
  request: {
    params: z.object({
      tableId: z.string(),
    }),
  },
  responses: {
    201: {
      description: 'Returns data about the undo operation.',
      content: {
        'application/json': {
          schema: undoVoSchema,
        },
      },
    },
  },
  tags: ['record'],
});

export async function undo(tableId: string): Promise<AxiosResponse<IUndoVo>> {
  return axios.post<IUndoVo>(urlBuilder(OPERATION_UNDO, { tableId }));
}
