import { resolvePostgresDbOrTx } from '@teable/v2-adapter-db-postgres-shared';
import {
  DbFieldName,
  domainError,
  flattenAndSpecs,
  isUndoRedoReplay,
  TableAddFieldSpec,
  TableAddFieldsSpec,
  TableDuplicateFieldSpec,
  type DomainError,
  type Field,
  type IExecutionContext,
  type ISpecification,
  type ITableSpecVisitor,
  type Table,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  baseRecordColumnNames,
  convertNameToValidCharacter,
  ensureUniqueDbFieldName,
} from '../naming';

export const reservedFieldNames = (table: Table): Set<string> => {
  const reserved = new Set(baseRecordColumnNames);
  for (const field of table.getFields()) {
    const name = field.dbFieldName().andThen((value) => value.value());
    if (name.isOk()) reserved.add(name.value);
  }
  return reserved;
};

export const assignFieldColumnName = (
  field: Field,
  reserved: Set<string>,
  occupiedName?: string
): Result<string, DomainError> => {
  const base =
    occupiedName?.slice(0, 40) ?? convertNameToValidCharacter(field.name().toString(), 40);
  const next = ensureUniqueDbFieldName(base, reserved);
  reserved.add(next);
  return DbFieldName.rehydrate(next).andThen((name) =>
    (occupiedName ? field.renameDbFieldName(name) : field.setDbFieldName(name)).map(() => next)
  );
};

/** Resolve new fields before metadata persistence or Explain captures the corresponding DDL. */
export const prepareFieldColumnNames = async (
  dataDb: Kysely<V1TeableDatabase>,
  context: IExecutionContext,
  table: Table,
  mutateSpec: ISpecification<Table, ITableSpecVisitor>
): Promise<Result<void, DomainError>> => {
  const added = flattenAndSpecs(mutateSpec).flatMap<Field>((spec) => {
    // Fieldless-table repair owns a fixed column, including on a split-commit retry.
    if (spec instanceof TableAddFieldSpec) return spec.requiresFreshId() ? [] : [spec.field()];
    if (spec instanceof TableAddFieldsSpec) return spec.fields();
    if (spec instanceof TableDuplicateFieldSpec) return [spec.newField()];
    return [];
  });
  if (!added.length) return ok(undefined);

  const location = table.dbTableName().andThen((name) => name.value());
  if (location.isErr()) return err(location.error);
  const db = resolvePostgresDbOrTx(dataDb, context, 'data');
  const reserved = reservedFieldNames(table);
  const occupied = new Set<string>();
  try {
    // Use the DDL parser and schema plugins without executing DDL. A SELECT parser would
    // treat " as " in a legacy table name as an alias. Leave search_path resolution to Postgres.
    const { schema, identifier } = db.schema.createTable(location.value).toOperationNode()
      .table.table;
    const relation = (
      schema ? sql.id(schema.name, identifier.name) : sql.id(identifier.name)
    ).compile(db).sql;
    const { rows } = await sql<{ attname: string }>`
      SELECT attname FROM pg_catalog.pg_attribute
      WHERE attrelid = pg_catalog.to_regclass(${relation}) AND attnum > 0 AND NOT attisdropped
    `.execute(db);
    for (const { attname } of rows) {
      reserved.add(attname);
      occupied.add(attname);
    }
  } catch (error) {
    return err(
      domainError.infrastructure({ message: `Failed to read field column names: ${String(error)}` })
    );
  }

  for (const field of added) {
    const name = field
      .dbFieldName()
      .andThen((value) => value.value())
      .unwrapOr(undefined);
    // Undo snapshots can own the existing column. Unnamed fields still need a fresh one.
    if (name && (isUndoRedoReplay(context) || !occupied.has(name))) continue;
    const assigned = assignFieldColumnName(field, reserved, name);
    if (assigned.isErr()) return err(assigned.error);
  }
  return ok(undefined);
};
