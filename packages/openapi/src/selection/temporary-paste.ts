import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { recordSchema } from '@teable/core';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';
import { clipboardFieldSchema } from './paste';
import { rangesRoSchema } from './range';

export const TEMPORARY_PASTE_URL = '/table/{tableId}/selection/temporaryPaste';
export const TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER = 'X-Teable-Skipped-User-Count';

export const temporaryPasteRoSchema = rangesRoSchema
  .pick({
    viewId: true,
    ranges: true,
    projection: true,
    ignoreViewQuery: true,
  })
  .extend({
    content: z
      .string()
      .or(z.array(z.array(z.unknown())))
      .meta({
        description: 'Content to paste',
        example: 'John\tDoe\tjohn.doe@example.com',
      }),
    header: z.array(clipboardFieldSchema).optional().meta({
      description: 'Table header for paste operation',
      example: [],
    }),
  });

export type ITemporaryPasteRo = z.infer<typeof temporaryPasteRoSchema>;

export const temporaryPasteVoSchema = z.array(
  recordSchema.pick({
    fields: true,
  })
);

export type ITemporaryPasteVo = z.infer<typeof temporaryPasteVoSchema>;

export const temporaryPasteRoute: RouteConfig = registerRoute({
  method: 'patch',
  path: TEMPORARY_PASTE_URL,
  summary: 'Preview paste operation results',
  description:
    'Preview typecast paste values without inserting records or updating cells. Typecasting may create select choices when automatic option creation is allowed; choice names must respect the configured length limit (1000 characters by default).',
  request: {
    params: z.object({
      tableId: z.string(),
    }),
    body: {
      content: {
        'application/json': {
          schema: temporaryPasteRoSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Paste successfully',
      headers: {
        [TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER]: {
          description: 'Number of distinct copied users unavailable in the destination.',
          schema: { type: 'integer', minimum: 1 },
        },
      },
      content: {
        'application/json': {
          schema: temporaryPasteVoSchema,
        },
      },
    },
  },
  tags: ['selection'],
});

export const temporaryPaste = async (tableId: string, pasteRo: ITemporaryPasteRo) => {
  return axios.patch<ITemporaryPasteVo>(
    urlBuilder(TEMPORARY_PASTE_URL, {
      tableId,
    }),
    pasteRo
  );
};
