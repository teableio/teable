import { HttpErrorCode } from '@teable/core';
import { z } from '../zod';

export const SEARCH_REQUIRES_ACCELERATION = 'search_requires_acceleration';

const detailsSchema = z.object({
  feature: z.literal('searchAcceleration'),
  reason: z.literal(SEARCH_REQUIRES_ACCELERATION),
});

export const searchAccelerationRequiredErrorSchema = z.union([
  z.object({
    status: z.literal(403),
    code: z.literal(HttpErrorCode.RESTRICTED_RESOURCE),
    data: detailsSchema,
  }),
  z.object({
    status: z.literal(403),
    code: z.literal('FORBIDDEN'),
    data: z.object({
      domainErrorCode: z.literal(HttpErrorCode.RESTRICTED_RESOURCE),
      details: detailsSchema,
    }),
  }),
]);

export type ISearchAccelerationRequiredError = z.infer<
  typeof searchAccelerationRequiredErrorSchema
>;

export function isSearchAccelerationRequiredError(
  error: unknown
): error is ISearchAccelerationRequiredError {
  return searchAccelerationRequiredErrorSchema.safeParse(error).success;
}
