import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { fieldVoSchema, filterSchema, lookupOptionsVoSchema } from '@teable/core';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';
import { cellSchema, rangesRoSchema } from './range';

export const PASTE_URL = '/table/{tableId}/selection/paste';

// Copy headers can carry persisted lookup options (linkFieldId without link metadata)
// when mapped straight from domain DTOs, alongside hydrated field VOs.
const clipboardLookupOptionsSchema = z.union([
  lookupOptionsVoSchema,
  z
    .object({
      foreignTableId: z.string(),
      lookupFieldId: z.string(),
      linkFieldId: z.string(),
    })
    .loose(),
  z
    .object({
      foreignTableId: z.string(),
      lookupFieldId: z.string(),
      filter: filterSchema,
    })
    .loose(),
]);

export const clipboardFieldSchema = fieldVoSchema.extend({
  lookupOptions: z.preprocess(
    (value) => (value === null ? undefined : value),
    clipboardLookupOptionsSchema.optional()
  ),
  sharedUser: z.literal(true).optional().meta({
    description: 'Rich clipboard user values from a share contain IDs without email addresses.',
  }),
});

export type IClipboardFieldVo = z.infer<typeof clipboardFieldSchema>;

export const pasteRoSchema = rangesRoSchema.extend({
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

export type IPasteRo = z.infer<typeof pasteRoSchema>;

export const pasteVoSchema = z.object({
  ranges: z.tuple([cellSchema, cellSchema]),
  skippedUserCount: z.number().int().positive().optional().meta({
    description: 'Number of distinct copied users unavailable in the destination.',
  }),
});

export type IPasteVo = z.infer<typeof pasteVoSchema>;

export const PasteRoute: RouteConfig = registerRoute({
  method: 'patch',
  path: PASTE_URL,
  summary: 'Paste content into selected range',
  description: 'Apply paste operation to insert content into the selected table range',
  request: {
    params: z.object({
      tableId: z.string(),
    }),
    body: {
      content: {
        'application/json': {
          schema: pasteRoSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Paste successfully',
      content: {
        'application/json': {
          schema: pasteVoSchema,
        },
      },
    },
  },
  tags: ['selection'],
});

export const paste = async (tableId: string, pasteRo: IPasteRo) => {
  return axios.patch<IPasteVo>(
    urlBuilder(PASTE_URL, {
      tableId,
    }),
    pasteRo
  );
};
