import {
  holdsAttachments,
  isPublicAttachment,
  presentAttachmentCells,
  type DomainError,
  type IAttachmentUrlSignerService,
  type Table,
} from '@teable/v2-core';
import { ok, type Result } from 'neverthrow';

import type { BoundDataQueryPlan } from './BoundDataQueryPlan';
import type { DataQueryResult } from './ports';

/**
 * Presents the attachments a query returns, as the record reads do: the fields a records query
 * selects and the group keys of an aggregate. A public link names its record, so a field with
 * public links gets them only in record rows that also select that source's `id`.
 */
export const presentDataQueryAttachments = async (
  result: DataQueryResult,
  plan: BoundDataQueryPlan,
  tables: ReadonlyMap<string, Table>,
  signer: IAttachmentUrlSignerService
): Promise<Result<DataQueryResult, DomainError>> => {
  if (!result.rows.length) return ok(result);
  // a group key stands for many records, as a distinct row may, so neither names one
  const fieldOutputs =
    plan.kind === 'records'
      ? plan.projections.flatMap((projection) => (projection.kind === 'field' ? [projection] : []))
      : plan.groupBy;
  const outputs = fieldOutputs.flatMap((projection) => {
    if (projection.bucket !== undefined) return [];
    const table = tables.get(projection.source);
    const field = table?.getField((candidate) => candidate.id().toString() === projection.fieldId);
    if (!table || !field?.isOk() || !holdsAttachments(field.value)) return [];
    const idAliases =
      plan.resultGrain === 'record' && isPublicAttachment(field.value)
        ? plan.projections.flatMap((other) =>
            other.kind === 'system' && other.system === 'id' && other.source === projection.source
              ? [other.alias]
              : []
          )
        : [];
    const location = { tableId: table.id().toString(), fieldId: field.value.id().toString() };
    return [{ alias: projection.alias, location, idAliases }];
  });
  if (!outputs.length) return ok(result);

  const cells = result.rows.flatMap((row, index) =>
    outputs.flatMap(({ alias, location, idAliases }) => {
      if (!Object.hasOwn(row, alias) || row[alias] == null) return [];
      // a composition may return any one of the source's id aliases
      const recordId = idAliases
        .map((idAlias) => row[idAlias])
        .find((id): id is string => typeof id === 'string');
      const publicAt = recordId ? { ...location, recordId } : undefined;
      return [{ index, alias, value: row[alias], publicAt }];
    })
  );
  if (!cells.length) return ok(result);
  return (await presentAttachmentCells(cells, signer)).map((values) => {
    const rows = result.rows.map((row) => ({ ...row }));
    cells.forEach(({ index, alias }, i) => {
      rows[index]![alias] = values[i];
    });
    return { ...result, rows };
  });
};
