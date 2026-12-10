import type { IGroupPoint } from '@teable/openapi';
import { GroupPointType } from '@teable/openapi';
import {
  holdsAttachments,
  presentAttachmentCells,
  presentRecordAttachments,
  v2CoreTokens,
  type DomainError,
  type FieldKeyType,
  type IAttachmentUrlSignerService,
  type Table,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { Result } from 'neverthrow';
import { throwV2QueryDomainError } from '../aggregation/open-api/aggregation-v2-result.mapper';

export const signerOf = (container: DependencyContainer) =>
  container.resolve<IAttachmentUrlSignerService>(v2CoreTokens.attachmentUrlSignerService);

const unwrapOrFail = <T>(result: Result<T, DomainError>): T => {
  if (result.isErr()) throwV2QueryDomainError(result.error);
  return result.value;
};

/** `presentRecordAttachments` with the container's signer; a failure throws the HTTP error. */
export const presentRecordReadAttachments = async <
  T extends { id?: string; fields: Record<string, unknown> },
>(
  table: Table,
  records: ReadonlyArray<T>,
  fieldKeyType: FieldKeyType,
  container: DependencyContainer
): Promise<T[]> =>
  unwrapOrFail(await presentRecordAttachments(table, records, fieldKeyType, signerOf(container)));

/**
 * Presents the attachments in group headers with the container's signer; `groupFieldIds` names the
 * field at each depth. A header names no record, so it gets no public links. A failure throws the
 * HTTP error.
 */
export const presentGroupPointAttachments = async (
  table: Table,
  groupPoints: IGroupPoint[],
  groupFieldIds: ReadonlyArray<string>,
  container: DependencyContainer
): Promise<IGroupPoint[]> => {
  const attachmentFieldIds = new Set(
    table
      .getFields()
      .filter(holdsAttachments)
      .map((field) => field.id().toString())
  );
  const headers = groupPoints.flatMap((point, index) =>
    point.type === GroupPointType.Header &&
    point.id !== 'unknown' &&
    attachmentFieldIds.has(groupFieldIds[point.depth] ?? '')
      ? [{ index, value: point.value }]
      : []
  );
  if (!headers.length) return groupPoints;

  const values = unwrapOrFail(await presentAttachmentCells(headers, signerOf(container)));
  const presented = [...groupPoints];
  headers.forEach(({ index }, i) => {
    presented[index] = { ...groupPoints[index]!, value: values[i] } as IGroupPoint;
  });
  return presented;
};
