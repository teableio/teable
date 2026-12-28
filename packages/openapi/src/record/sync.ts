import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { AxiosResponse } from 'axios';
import { axios } from '../axios';
import { registerRoute, urlBuilder } from '../utils';
import { z } from '../zod';

export const maxSyncRows = 10000;
const sessionId = z.string().min(1).max(100);
const fieldId = z.string().regex(/^fld[\w-]+$/);
const row = z.object({ fields: z.record(fieldId, z.unknown()) }).strict();
const decision = z
  .object({
    index: z
      .number()
      .int()
      .min(0)
      .max(maxSyncRows - 1),
    recordId: z.string().min(1).nullable(),
  })
  .strict();
const decisions = z.array(decision).max(maxSyncRows).optional();
const previewToken = z.string().length(64);

export const syncRecordsRoSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('start'),
      expectedRows: z.number().int().min(0).max(maxSyncRows),
      matchFields: z.array(fieldId).min(1).optional(),
      records: z.array(row).max(1000),
    })
    .strict(),
  z
    .object({
      action: z.literal('append'),
      sessionId,
      part: z.number().int().min(1).max(maxSyncRows),
      records: z.array(row).min(1).max(1000),
    })
    .strict(),
  z.object({ action: z.literal('abort'), sessionId }).strict(),
  z.object({ action: z.literal('preview'), sessionId, decisions }).strict(),
  z
    .object({
      action: z.literal('commit'),
      sessionId,
      decisions,
      previewToken,
      confirmComplete: z.literal(true),
      confirmEmpty: z.literal(true).optional(),
    })
    .strict(),
]);

export const syncRecordsVoSchema = z.object({
  sessionId,
  summary: z
    .object({
      created: z.number(),
      updated: z.number(),
      unchanged: z.number(),
      deleted: z.number(),
    })
    .optional(),
  suggestions: z.array(decision).optional(),
  deleteIds: z.array(z.string()).optional(),
  previewToken: previewToken.optional(),
});

export type ISyncRecordsRo = z.infer<typeof syncRecordsRoSchema>;
export type ISyncRecordsVo = z.infer<typeof syncRecordsVoSchema>;
export const SYNC_RECORDS = '/table/{tableId}/record/sync';

export const SyncRecordsRoute: RouteConfig = registerRoute({
  method: 'post',
  path: SYNC_RECORDS,
  summary: 'Synchronize a complete record snapshot',
  description: `Replace a delete-all and reinsert loop with these requests to the same endpoint. Requires unrestricted table record read, create, update and delete access. Use field IDs and native cell values. Omitted columns are preserved on matched rows. Send null to clear a cell. Row order is ignored. Preview rejects cyclic swaps and chains requiring more than 32 sequential unique value transfers. Resolve these separately before syncing.

1. Send {"action":"start","expectedRows":1,"matchFields":["fldKey"],"records":[{"fields":{"fldKey":"A","fldAmount":2}}]}. Set expectedRows from the complete source before uploading. A single field or a combination must be nonempty and unique in each dataset. No unique constraint is needed. The returned sessionId belongs to this table and caller for one hour.
2. For larger inputs send {"action":"append","sessionId":"…","part":1,"records":[…]} in consecutive parts starting at 1. Each caller can have eight open uploads. Limits are 1,000 records per part, 10,000 rows on either side, 16 MiB of staged JSON and 32 MiB of projected existing cells.
3. Send {"action":"preview","sessionId":"…"}. Without matchFields send the same columns on every row. Exact matches are retained. Review suggestions for every other zero-based input index and preview again with decisions such as [{"index":0,"recordId":"recExisting"}] or recordId null to create. Counts and deleteIds are provisional until a previewToken is returned.
4. Check deleteIds before sending {"action":"commit","sessionId":"…","previewToken":"…","confirmComplete":true} with the same decisions. This applies the entire change atomically, including deleting all absent rows. Empty snapshots also require confirmEmpty true. Preview again if the table changed. Send {"action":"abort","sessionId":"…"} to discard an upload.`,
  request: {
    params: z.object({ tableId: z.string() }),
    body: { content: { 'application/json': { schema: syncRecordsRoSchema } } },
  },
  responses: {
    200: {
      description: 'Upload receipt, preview including unresolved suggestions, or committed counts.',
      content: { 'application/json': { schema: syncRecordsVoSchema } },
    },
  },
  tags: ['record'],
});

export function syncRecords(
  tableId: string,
  input: ISyncRecordsRo
): Promise<AxiosResponse<ISyncRecordsVo>> {
  return axios.post<ISyncRecordsVo>(urlBuilder(SYNC_RECORDS, { tableId }), input);
}
