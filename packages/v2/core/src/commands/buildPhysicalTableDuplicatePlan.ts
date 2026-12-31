import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import { domainError } from '../domain/shared/DomainError';
import type { Field } from '../domain/table/fields/Field';
import { FieldType } from '../domain/table/fields/FieldType';
import { LastModifiedByField } from '../domain/table/fields/types/LastModifiedByField';
import { LastModifiedTimeField } from '../domain/table/fields/types/LastModifiedTimeField';
import { LinkField } from '../domain/table/fields/types/LinkField';
import type { Table } from '../domain/table/Table';
import type { IExecutionContext } from '../ports/ExecutionContext';
import type {
  PhysicalJunctionCopy,
  PhysicalTableDuplicateColumn,
  PhysicalTableDuplicatePlan,
} from '../ports/TableRecordRepository';

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const isLinkField = (field: Field): field is LinkField => field instanceof LinkField;

const resolveDbFieldName = (field: Field): Result<string, DomainError> =>
  field.dbFieldName().andThen((dbFieldName) => dbFieldName.value());

const isNamedJunctionTable = (fkHostTableName: string): boolean =>
  fkHostTableName.includes('junction_');

/**
 * True when FK storage lives on a separate physical table (junction / dedicated
 * link host), not on the main record table or a foreign table host.
 */
const isSeparateLinkHostTable = (
  fkHostTableName: string,
  mainTableName: string,
  foreignTableId: string,
  isSelfLink: boolean
): boolean => {
  if (fkHostTableName === mainTableName) {
    return false;
  }
  if (isNamedJunctionTable(fkHostTableName)) {
    return true;
  }
  // Foreign-hosted oneMany two-way: fkHost ends with foreign table id.
  // Self-links never use the foreign table as a distinct host.
  if (!isSelfLink && fkHostTableName.endsWith(`.${foreignTableId}`)) {
    return false;
  }
  // Custom dedicated host (e.g. unit fixtures use `__source_related`).
  return true;
};

export type PhysicalTableDuplicateSourcePath =
  | 'physical-candidate'
  | 'hydrated-required'
  | 'unknown';

/**
 * Source-only physical-copy admission. Final plan construction still waits for repository-assigned
 * target physical metadata, while missing source metadata remains unknown rather than hydrated.
 */
export const classifyPhysicalTableDuplicateSourcePath = (
  sourceTable: Table
): PhysicalTableDuplicateSourcePath => {
  const sourceTableName = sourceTable.dbTableName().andThen((name) => name.value());
  if (sourceTableName.isErr()) return 'unknown';

  for (const field of sourceTable.getFields()) {
    if (field.type().equals(FieldType.button())) continue;
    if (field instanceof LastModifiedTimeField || field instanceof LastModifiedByField) continue;
    if (!(field instanceof LinkField)) {
      if (resolveDbFieldName(field).isErr()) return 'unknown';
      continue;
    }
    if (!field.config().hasDbConfig()) return 'unknown';

    const host = field.fkHostTableNameString();
    if (host.isErr()) return 'unknown';
    if (host.value === sourceTableName.value) continue;

    const isSelfLink = field.foreignTableId().equals(sourceTable.id());
    if (
      isSeparateLinkHostTable(
        host.value,
        sourceTableName.value,
        field.foreignTableId().toString(),
        isSelfLink
      )
    ) {
      continue;
    }
    return 'hydrated-required';
  }
  return 'physical-candidate';
};

export const canUsePhysicalTableDuplicate = (sourceTable: Table): boolean =>
  classifyPhysicalTableDuplicateSourcePath(sourceTable) === 'physical-candidate';

const asLinkField = (field: Field): LinkField | undefined => {
  if (field instanceof LinkField) {
    return field;
  }
  return undefined;
};

/**
 * Build an INSERT…SELECT plan that preserves source `__id` values (V1 semantics)
 * and remaps field/view physical columns via the duplicate id maps.
 *
 * Link storage (external + self, T6156):
 * - main-table link cell jsonb columns
 * - host-table FK columns (`__fk_*`) when FK lives on the main table
 * - junction tables listed in `junctionCopies` (deduped for two-way pairs)
 */
export const buildPhysicalTableDuplicatePlan = (params: {
  sourceTable: Table;
  targetTable: Table;
  fieldIdMap: ReadonlyMap<string, string>;
  viewIdMap: ReadonlyMap<string, string>;
  initiator?: IExecutionContext['initiator'];
}): Result<PhysicalTableDuplicatePlan, DomainError> => {
  return safeTry<PhysicalTableDuplicatePlan, DomainError>(function* () {
    const sourceDbTableName = yield* params.sourceTable.dbTableName();
    const sourceTableName = yield* sourceDbTableName.value();
    const targetDbTableName = yield* params.targetTable.dbTableName();
    const targetTableName = yield* targetDbTableName.value();

    const targetFieldsById = new Map(
      params.targetTable.getFields().map((field) => [field.id().toString(), field] as const)
    );

    const columns: PhysicalTableDuplicateColumn[] = [
      { targetColumn: '__id', sourceSql: quoteIdent('__id') },
      { targetColumn: '__created_by', sourceSql: quoteIdent('__created_by') },
      { targetColumn: '__version', sourceSql: '1' },
    ];

    if (params.targetTable.actorStorageVersion() === 1) {
      const literal = (value: string | undefined) =>
        value === undefined ? 'NULL' : `'${value.replaceAll("'", "''")}'`;
      columns.push(
        { targetColumn: '__created_by_actor_type', sourceSql: literal(params.initiator?.type) },
        { targetColumn: '__created_by_actor_id', sourceSql: literal(params.initiator?.id) },
        { targetColumn: '__last_modified_by_actor_type', sourceSql: 'NULL' },
        { targetColumn: '__last_modified_by_actor_id', sourceSql: 'NULL' }
      );
    }

    const mappedMainColumns = new Set<string>([
      ...columns.map((column) => column.targetColumn),
      '__created_by_actor_type',
      '__created_by_actor_id',
      '__last_modified_by_actor_type',
      '__last_modified_by_actor_id',
    ]);

    // Non-link durable columns (including computed/formula stored values).
    for (const sourceField of params.sourceTable.getFields()) {
      if (sourceField.type().equals(FieldType.button())) {
        continue;
      }
      // A copied record has no edit history, including field-specific tracking.
      if (
        sourceField instanceof LastModifiedTimeField ||
        sourceField instanceof LastModifiedByField
      ) {
        continue;
      }
      if (isLinkField(sourceField)) {
        continue;
      }

      const sourceFieldId = sourceField.id().toString();
      const targetFieldId = params.fieldIdMap.get(sourceFieldId);
      if (!targetFieldId) {
        continue;
      }
      const targetField = targetFieldsById.get(targetFieldId);
      if (!targetField) {
        continue;
      }

      const sourceColumnResult = resolveDbFieldName(sourceField);
      const targetColumnResult = resolveDbFieldName(targetField);
      if (sourceColumnResult.isErr() || targetColumnResult.isErr()) {
        continue;
      }
      if (mappedMainColumns.has(targetColumnResult.value)) {
        continue;
      }
      mappedMainColumns.add(targetColumnResult.value);

      columns.push({
        targetColumn: targetColumnResult.value,
        sourceSql: quoteIdent(sourceColumnResult.value),
      });
    }

    const junctionCopies: PhysicalJunctionCopy[] = [];
    const junctionPairKeys = new Set<string>();

    for (const sourceField of params.sourceTable.getFields()) {
      const sourceLink = asLinkField(sourceField);
      if (!sourceLink) {
        continue;
      }

      const sourceFieldId = sourceLink.id().toString();
      const targetFieldId = params.fieldIdMap.get(sourceFieldId);
      if (!targetFieldId) {
        continue;
      }
      const targetField = targetFieldsById.get(targetFieldId);
      const targetLink = targetField ? asLinkField(targetField) : undefined;
      if (!targetLink) {
        continue;
      }

      if (!sourceLink.config().hasDbConfig() || !targetLink.config().hasDbConfig()) {
        return err(
          domainError.validation({
            message: `Physical table duplicate requires link db config for field ${sourceFieldId}`,
          })
        );
      }

      const sourceFkHost = yield* sourceLink.fkHostTableNameString();
      const targetFkHost = yield* targetLink.fkHostTableNameString();
      const sourceSelfKey = yield* sourceLink.selfKeyNameString();
      const sourceForeignKey = yield* sourceLink.foreignKeyNameString();
      const targetSelfKey = yield* targetLink.selfKeyNameString();
      const targetForeignKey = yield* targetLink.foreignKeyNameString();

      // Link cell payload column on the main table (jsonb titles/ids used by reads).
      const sourceCellColumnResult = resolveDbFieldName(sourceLink);
      const targetCellColumnResult = resolveDbFieldName(targetLink);
      if (sourceCellColumnResult.isOk() && targetCellColumnResult.isOk()) {
        const targetCellColumn = targetCellColumnResult.value;
        if (!mappedMainColumns.has(targetCellColumn)) {
          mappedMainColumns.add(targetCellColumn);
          columns.push({
            targetColumn: targetCellColumn,
            sourceSql: quoteIdent(sourceCellColumnResult.value),
          });
        }
      }

      // Host-table FK storage (manyOne / oneOne): copy non-__id key columns on main table.
      if (sourceFkHost === sourceTableName && targetFkHost === targetTableName) {
        for (const [sourceKey, targetKey] of [
          [sourceSelfKey, targetSelfKey],
          [sourceForeignKey, targetForeignKey],
        ] as const) {
          if (sourceKey === '__id' || targetKey === '__id') {
            continue;
          }
          if (mappedMainColumns.has(targetKey)) {
            continue;
          }
          mappedMainColumns.add(targetKey);
          columns.push({
            targetColumn: targetKey,
            sourceSql: quoteIdent(sourceKey),
          });
        }
        continue;
      }

      const isSelfLink = sourceLink.foreignTableId().equals(params.sourceTable.id());
      const sourceForeignTableId = sourceLink.foreignTableId().toString();

      // Junction / dedicated link-host storage (manyMany, one-way oneMany, self-links).
      if (
        isSeparateLinkHostTable(sourceFkHost, sourceTableName, sourceForeignTableId, isSelfLink) &&
        isSeparateLinkHostTable(
          targetFkHost,
          targetTableName,
          targetLink.foreignTableId().toString(),
          targetLink.foreignTableId().equals(params.targetTable.id())
        )
      ) {
        const pairKey = `${sourceFkHost}:${targetFkHost}`;
        if (junctionPairKeys.has(pairKey)) {
          continue;
        }
        junctionPairKeys.add(pairKey);
        junctionCopies.push({
          sourceJunctionTable: sourceFkHost,
          targetJunctionTable: targetFkHost,
          sourceSelfKey,
          sourceForeignKey,
          targetSelfKey,
          targetForeignKey,
        });
        continue;
      }

      // e.g. two-way oneMany hosted on the foreign table — fall back to hydrate.
      return err(
        domainError.validation({
          message: `Physical table duplicate cannot map link storage for field ${sourceFieldId} (sourceHost=${sourceFkHost}, targetHost=${targetFkHost})`,
        })
      );
    }

    const ensureTargetOrderColumns: string[] = [];
    for (const [sourceViewId, targetViewId] of params.viewIdMap.entries()) {
      ensureTargetOrderColumns.push(targetViewId);
      columns.push({
        targetColumn: `__row_${targetViewId}`,
        sourceSql: quoteIdent(`__row_${sourceViewId}`),
      });
    }

    return ok({
      sourceTableId: params.sourceTable.id(),
      sourceTableName,
      targetTableName,
      columns,
      ensureTargetOrderColumns,
      junctionCopies,
    });
  });
};
