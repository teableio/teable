import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { match } from 'ts-pattern';
import { z } from 'zod';

import { BaseId } from '../domain/base/BaseId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { DbTableName } from '../domain/table/DbTableName';
import { FieldType } from '../domain/table/fields/FieldType';
import type { LinkForeignTableReference } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { RecordId } from '../domain/table/records/RecordId';
import { Table } from '../domain/table/Table';
import type { TableBuildOptions, TableBuilder } from '../domain/table/TableBuilder';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import { ViewName } from '../domain/table/views/ViewName';
import type { IExecutionContext } from '../ports/ExecutionContext';
import type { ITableFieldInput } from '../schemas/field';
import { createTableInputSchema } from '../schemas/table/createTable.schema';
import type { RecordFieldValues } from './CreateRecordCommand';
import {
  collectForeignTableReferences,
  type ICreateTableFieldSpec,
  parseTableFieldSpec,
  resolveTableFieldInputs,
} from './TableFieldSpecs';

export type ICreateTableCommandInput = z.input<typeof createTableInputSchema>;

export type CreateTableRecordSeed = {
  id?: RecordId;
  fieldValues: RecordFieldValues;
};

// A caller names only the table: its schema is always the base's own, so a
// table cannot be created in, or point its metadata at, another schema.
const tableStorageNamePattern = /^[a-z_]\w{0,62}$/i;

const resolveCreateDbTableName = (
  baseId: BaseId,
  raw: string | undefined
): Result<DbTableName | undefined, DomainError> => {
  if (!raw) return ok(undefined);
  const schemaPrefix = `${baseId.toString()}.`;
  const tableName = raw.startsWith(schemaPrefix) ? raw.slice(schemaPrefix.length) : raw;
  if (!tableStorageNamePattern.test(tableName)) {
    return err(
      domainError.validation({
        code: 'validation.table.db_table_name_invalid',
        message:
          'dbTableName must be a table name of letters, digits and underscores, starting with a letter or underscore, in the base schema',
      })
    );
  }
  return DbTableName.rehydrate(`${schemaPrefix}${tableName}`);
};

export type CreateTableCommandOptions = {
  t?: (key: string, options?: Record<string, unknown>) => string;
  executionContext?: IExecutionContext;
};

export interface ICreateTableViewSpec {
  applyTo(builder: TableBuilder): void;
}

class CreateGridViewSpec implements ICreateTableViewSpec {
  private constructor(private readonly name: ViewName) {}

  static create(name: ViewName): CreateGridViewSpec {
    return new CreateGridViewSpec(name);
  }

  applyTo(builder: TableBuilder): void {
    builder.view().grid().withName(this.name).done();
  }
}

class CreateKanbanViewSpec implements ICreateTableViewSpec {
  private constructor(private readonly name: ViewName) {}

  static create(name: ViewName): CreateKanbanViewSpec {
    return new CreateKanbanViewSpec(name);
  }

  applyTo(builder: TableBuilder): void {
    builder.view().kanban().withName(this.name).done();
  }
}

class CreateGalleryViewSpec implements ICreateTableViewSpec {
  private constructor(private readonly name: ViewName) {}

  static create(name: ViewName): CreateGalleryViewSpec {
    return new CreateGalleryViewSpec(name);
  }

  applyTo(builder: TableBuilder): void {
    builder.view().gallery().withName(this.name).done();
  }
}

class CreateCalendarViewSpec implements ICreateTableViewSpec {
  private constructor(private readonly name: ViewName) {}

  static create(name: ViewName): CreateCalendarViewSpec {
    return new CreateCalendarViewSpec(name);
  }

  applyTo(builder: TableBuilder): void {
    builder.view().calendar().withName(this.name).done();
  }
}

class CreateFormViewSpec implements ICreateTableViewSpec {
  private constructor(private readonly name: ViewName) {}

  static create(name: ViewName): CreateFormViewSpec {
    return new CreateFormViewSpec(name);
  }

  applyTo(builder: TableBuilder): void {
    builder.view().form().withName(this.name).done();
  }
}

class CreatePluginViewSpec implements ICreateTableViewSpec {
  private constructor(private readonly name: ViewName) {}

  static create(name: ViewName): CreatePluginViewSpec {
    return new CreatePluginViewSpec(name);
  }

  applyTo(builder: TableBuilder): void {
    builder.view().plugin().withName(this.name).done();
  }
}

const sequence = <T>(
  values: ReadonlyArray<Result<T, DomainError>>
): Result<ReadonlyArray<T>, DomainError> =>
  values.reduce<Result<ReadonlyArray<T>, DomainError>>(
    (acc, next) => acc.andThen((arr) => next.map((v) => [...arr, v])),
    ok([])
  );

export class CreateTableCommand {
  private constructor(
    readonly baseId: BaseId,
    readonly tableId: TableId | undefined,
    readonly tableName: TableName,
    readonly dbTableName: DbTableName | undefined,
    readonly fields: ReadonlyArray<ICreateTableFieldSpec>,
    readonly views: ReadonlyArray<ICreateTableViewSpec>,
    readonly records: ReadonlyArray<CreateTableRecordSeed>
  ) {}

  static create(
    raw: unknown,
    options?: CreateTableCommandOptions
  ): Result<CreateTableCommand, DomainError> {
    const parsed = createTableInputSchema.safeParse(raw);
    if (!parsed.success)
      return err(
        domainError.validation({
          message: 'Invalid CreateTableCommand input',
          details: z.formatError(parsed.error),
        })
      );
    const tableIdResult: Result<TableId | undefined, DomainError> = parsed.data.tableId
      ? TableId.create(parsed.data.tableId)
      : ok<TableId | undefined, DomainError>(undefined);

    return BaseId.create(parsed.data.baseId).andThen((baseId) =>
      tableIdResult.andThen((tableId) =>
        resolveCreateDbTableName(baseId, parsed.data.dbTableName).andThen((dbTableName) =>
          TableName.create(parsed.data.name).andThen((tableName) =>
            this.parseFields(parsed.data.fields, options)
              .andThen((fields) =>
                this.parseViews(parsed.data.views).andThen((views) =>
                  this.parseRecords(parsed.data.records).map((records) => ({
                    fields,
                    views,
                    records,
                  }))
                )
              )
              .map(
                ({ fields, views, records }) =>
                  new CreateTableCommand(
                    baseId,
                    tableId,
                    tableName,
                    dbTableName,
                    fields,
                    views,
                    records
                  )
              )
          )
        )
      )
    );
  }

  foreignTableReferences(): Result<ReadonlyArray<LinkForeignTableReference>, DomainError> {
    return collectForeignTableReferences(this.fields);
  }

  private static parseFields(
    rawFields: ReadonlyArray<ITableFieldInput>,
    options?: CreateTableCommandOptions
  ): Result<ReadonlyArray<ICreateTableFieldSpec>, DomainError> {
    const fieldsToUse =
      rawFields.length > 0 ? rawFields : [{ type: 'singleLineText' as const, isPrimary: true }];

    const primaryIndexes = fieldsToUse
      .map((f, i) => ({ isPrimary: f.isPrimary === true, i }))
      .filter((x) => x.isPrimary)
      .map((x) => x.i);

    if (primaryIndexes.length > 1)
      return err(
        domainError.unexpected({ message: 'CreateTableCommand requires exactly one primary Field' })
      );

    const primaryIndex = primaryIndexes[0] ?? 0;

    // v1 parity (T6520): the primary field type is restricted at creation just
    // like on conversion — a checkbox/attachment/... first field is rejected
    // instead of being silently promoted to primary.
    const primaryFieldInput = fieldsToUse[primaryIndex];
    if (primaryFieldInput) {
      const primaryTypeResult = FieldType.create(primaryFieldInput.type);
      if (primaryTypeResult.isOk() && !primaryTypeResult.value.isPrimarySupported()) {
        return err(
          domainError.validation({
            message: `Field type ${primaryFieldInput.type} is not supported as primary field`,
          })
        );
      }
    }

    const fieldsWithPrimaryFlag = fieldsToUse.map((field, index) =>
      index === primaryIndex && field.isPrimary !== true ? { ...field, isPrimary: true } : field
    );

    return resolveTableFieldInputs(fieldsWithPrimaryFlag, [], { t: options?.t }).andThen(
      (resolvedFields) => {
        const specs = resolvedFields.map((field, index) =>
          parseTableFieldSpec(field, {
            isPrimary: index === primaryIndex,
            executionContext: options?.executionContext,
          })
        );

        return sequence(specs);
      }
    );
  }

  private static parseViews(
    rawViews: z.output<typeof createTableInputSchema>['views']
  ): Result<ReadonlyArray<ICreateTableViewSpec>, DomainError> {
    const viewsToUse =
      rawViews && rawViews.length > 0 ? rawViews : [{ type: 'grid' as const, name: 'Grid' }];

    const defaultViewNameByType = (type: string): string =>
      match(type)
        .with('calendar', () => 'Calendar')
        .with('kanban', () => 'Kanban')
        .with('form', () => 'Form')
        .with('gallery', () => 'Gallery')
        .with('plugin', () => 'Plugin')
        .otherwise(() => 'Grid');

    const specs = viewsToUse.map((view) => {
      const type = view.type ?? 'grid';
      const rawName = view.name ?? defaultViewNameByType(type);

      return ViewName.create(rawName).andThen((name) => {
        return match(type)
          .with('grid', () => ok(CreateGridViewSpec.create(name)))
          .with('kanban', () => ok(CreateKanbanViewSpec.create(name)))
          .with('gallery', () => ok(CreateGalleryViewSpec.create(name)))
          .with('calendar', () => ok(CreateCalendarViewSpec.create(name)))
          .with('form', () => ok(CreateFormViewSpec.create(name)))
          .with('plugin', () => ok(CreatePluginViewSpec.create(name)))
          .otherwise(() => err(domainError.validation({ message: 'Unsupported view type' })));
      });
    });

    return sequence(specs);
  }

  private static parseRecords(
    rawRecords: z.output<typeof createTableInputSchema>['records']
  ): Result<ReadonlyArray<CreateTableRecordSeed>, DomainError> {
    if (!rawRecords || rawRecords.length === 0) {
      return ok([]);
    }

    const records = rawRecords.map((record) => {
      const fieldValues = new Map(Object.entries(record.fields)) as RecordFieldValues;
      if (!record.id) {
        return ok({ fieldValues });
      }
      return RecordId.create(record.id).map((id) => ({ id, fieldValues }));
    });

    return sequence(records);
  }
}

export function buildTable(
  command: CreateTableCommand,
  options?: TableBuildOptions
): Result<Table, DomainError> {
  const builder = Table.builder().withBaseId(command.baseId).withName(command.tableName);
  if (command.tableId) {
    builder.withId(command.tableId);
  }
  if (command.dbTableName) {
    builder.withDbTableName(command.dbTableName);
  }

  for (const fieldSpec of command.fields) {
    fieldSpec.applyTo(builder);
  }

  for (const viewSpec of command.views) {
    viewSpec.applyTo(builder);
  }

  return builder.build(options).andThen((table) => {
    for (const fieldSpec of command.fields) {
      if (!fieldSpec.applyPostBuild) continue;
      const postBuildResult = fieldSpec.applyPostBuild(table);
      if (postBuildResult.isErr()) {
        return err(postBuildResult.error);
      }
    }

    return ok(table);
  });
}
