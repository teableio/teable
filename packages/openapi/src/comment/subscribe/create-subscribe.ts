import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../../axios';
import { registerRoute, urlBuilder } from '../../utils';
import { z } from '../../zod';

export const CREATE_COMMENT_SUBSCRIBE = '/comment/{tableId}/{recordId}/subscribe';

export const CreateCommentSubscribeRoute: RouteConfig = registerRoute({
  method: 'post',
  path: CREATE_COMMENT_SUBSCRIBE,
  description: 'Subscribe the current user to all comments of a record',
  request: {
    params: z.object({
      tableId: z.string(),
      recordId: z.string(),
    }),
  },
  responses: {
    201: {
      description: 'Successfully subscribe record comment.',
    },
    409: {
      description: 'A record takes one subscriber for now, and the place was taken.',
    },
  },
  tags: ['comment'],
});

export const createCommentSubscribe = async (tableId: string, recordId: string) => {
  return axios.post<void>(urlBuilder(CREATE_COMMENT_SUBSCRIBE, { tableId, recordId }));
};
