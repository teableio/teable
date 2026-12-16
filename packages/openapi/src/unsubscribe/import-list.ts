import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { notifyVoSchema } from '../attachment';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';

export const IMPORT_UNSUBSCRIBE_LIST = '/unsubscribe/import-list/{baseId}';

export const importUnsubscribeListRoSchema = z.object({
  notify: notifyVoSchema,
});

export type ImportUnsubscribeListRo = z.infer<typeof importUnsubscribeListRoSchema>;

export const importUnsubscribeListVoSchema = z.object({
  added: z.number().meta({ description: 'Addresses new to the list' }),
  existing: z.number().meta({
    description: 'Rows whose address was already on the list, or came earlier in the file',
  }),
  invalid: z.number().meta({ description: 'Rows without a valid address, left out' }),
});

export type IImportUnsubscribeListVo = z.infer<typeof importUnsubscribeListVoSchema>;

// The batches an import writes before it fails stay on the list. The error's `data`
// counts them under `imported`, which is absent when nothing was written.
export const importUnsubscribeListErrorDataSchema = z.object({
  imported: importUnsubscribeListVoSchema.pick({ added: true, existing: true }),
});

export type IImportUnsubscribeListErrorData = z.infer<typeof importUnsubscribeListErrorDataSchema>;

export const importUnsubscribeListRoute: RouteConfig = registerRoute({
  method: 'post',
  path: IMPORT_UNSUBSCRIBE_LIST,
  description:
    "Import unsubscribe list. Addresses are written in batches: when an import fails partway, the batches written before the failure stay on the list and the error's `data.imported` counts them.",
  request: {
    params: z.object({
      baseId: z.string(),
    }),
    body: {
      content: {
        'application/json': {
          schema: importUnsubscribeListRoSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Successful response',
      content: {
        'application/json': {
          schema: importUnsubscribeListVoSchema,
        },
      },
    },
  },
  tags: ['unsubscribe'],
});

export const importUnsubscribeList = async (
  baseId: string,
  importUnsubscribeListRo: ImportUnsubscribeListRo
) => {
  return axios.post<IImportUnsubscribeListVo>(
    urlBuilder(IMPORT_UNSUBSCRIBE_LIST, { baseId }),
    importUnsubscribeListRo
  );
};
