import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { match } from 'ts-pattern';

import { BaseId } from '../domain/base/BaseId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldType } from '../domain/table/fields/FieldType';
import type { LinkForeignTableReference } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { Table } from '../domain/table/Table';
import type { TableBuildOptions, TableBuilder } from '../domain/table/TableBuilder';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import { ViewId } from '../domain/table/views/ViewId';
import { ViewName } from '../domain/table/views/ViewName';
import type { IExecutionContext } from '../ports/ExecutionContext';
import type { ITableFieldInput } from '../schemas/field';
import {
  collectForeignTableReferences,
  type ICreateTableFieldSpec,
  type LinkStorageMode,
  parseTableFieldSpec,
  resolveTableFieldInputs,
} from './TableFieldSpecs';

/**
 * Input for building a table from raw data.
 */
export interface TableBuildInput {
  readonly baseId: string;
  readonly tableId?: string;
  readonly name: string;
  readonly fields: ReadonlyArray<ITableFieldInput>;
  readonly views?: ReadonlyArray<{ id?: string; type?: string; name?: string }>;
}

/**
 * Result of parsing table input.
 */
export interface ParsedTableInput {
  readonly baseId: BaseId;
  readonly tableId: TableId | undefined;
  readonly tableName: TableName;
  readonly fieldSpecs: ReadonlyArray<ICreateTableFieldSpec>;
  readonly viewSpecs: ReadonlyArray<ITableViewSpec>;
}

/**
 * Interface for view specifications.
 */
export interface ITableViewSpec {
  applyTo(builder: TableBuilder): void;
}

/**
 * Result of building a table.
 */
export interface TableBuildResult {
  readonly table: Table;
  readonly fieldSpecs: ReadonlyArray<ICreateTableFieldSpec>;
  readonly foreignTableReferences: ReadonlyArray<LinkForeignTableReference>;
}

// Helper to sequence Results
const sequence = <T>(
  values: ReadonlyArray<Result<T, DomainError>>
): Result<ReadonlyArray<T>, DomainError> =>
  values.reduce<Result<ReadonlyArray<T>, DomainError>>(
    (acc, next) => acc.andThen((arr) => next.map((value) => [...arr, value])),
    ok([])
  );

// --- View Spec implementations ---

class GridViewSpec implements ITableViewSpec {
  constructor(
    private readonly name: ViewName,
    private readonly id?: ViewId
  ) {}
  applyTo(builder: TableBuilder): void {
    const viewBuilder = builder.view().grid().withName(this.name);
    if (this.id) {
      viewBuilder.withId(this.id);
    }
    viewBuilder.done();
  }
}

class KanbanViewSpec implements ITableViewSpec {
  constructor(
    private readonly name: ViewName,
    private readonly id?: ViewId
  ) {}
  applyTo(builder: TableBuilder): void {
    const viewBuilder = builder.view().kanban().withName(this.name);
    if (this.id) {
      viewBuilder.withId(this.id);
    }
    viewBuilder.done();
  }
}

class GalleryViewSpec implements ITableViewSpec {
  constructor(
    private readonly name: ViewName,
    private readonly id?: ViewId
  ) {}
  applyTo(builder: TableBuilder): void {
    const viewBuilder = builder.view().gallery().withName(this.name);
    if (this.id) {
      viewBuilder.withId(this.id);
    }
    viewBuilder.done();
  }
}

class CalendarViewSpec implements ITableViewSpec {
  constructor(
    private readonly name: ViewName,
    private readonly id?: ViewId
  ) {}
  applyTo(builder: TableBuilder): void {
    const viewBuilder = builder.view().calendar().withName(this.name);
    if (this.id) {
      viewBuilder.withId(this.id);
    }
    viewBuilder.done();
  }
}

class FormViewSpec implements ITableViewSpec {
  constructor(
    private readonly name: ViewName,
    private readonly id?: ViewId
  ) {}
  applyTo(builder: TableBuilder): void {
    const viewBuilder = builder.view().form().withName(this.name);
    if (this.id) {
      viewBuilder.withId(this.id);
    }
    viewBuilder.done();
  }
}

class PluginViewSpec implements ITableViewSpec {
  constructor(
    private readonly name: ViewName,
    private readonly id?: ViewId
  ) {}
  applyTo(builder: TableBuilder): void {
    const viewBuilder = builder.view().plugin().withName(this.name);
    if (this.id) {
      viewBuilder.withId(this.id);
    }
    viewBuilder.done();
  }
}

// --- Parsing functions ---

export type TableInputParserOptions = {
  executionContext?: IExecutionContext;
  /** Internal snapshot/import recovery only; public mutation boundaries stay strict. */
  aiConfigMode?: 'strict' | 'trustedRehydrate';
  linkStorageMode?: LinkStorageMode;
  /** Lets a caller that builds many tables say which field an error belongs to. */
  mapFieldError?: (error: DomainError, field: ITableFieldInput) => DomainError;
};

/**
 * Parse raw field inputs into field specifications.
 */
export function parseFieldSpecs(
  rawFields: ReadonlyArray<ITableFieldInput>,
  options?: TableInputParserOptions
): Result<ReadonlyArray<ICreateTableFieldSpec>, DomainError> {
  const fieldsToUse =
    rawFields.length > 0
      ? rawFields
      : [{ type: 'singleLineText' as const, name: 'Name', isPrimary: true }];

  const primaryIndexes = fieldsToUse
    .map((f, i) => ({ isPrimary: f.isPrimary === true, i }))
    .filter((x) => x.isPrimary)
    .map((x) => x.i);

  if (primaryIndexes.length > 1)
    return err(domainError.unexpected({ message: 'Table requires exactly one primary Field' }));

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

  return resolveTableFieldInputs(fieldsWithPrimaryFlag, []).andThen((resolvedFields) => {
    const specs = resolvedFields.map((field, index) =>
      parseTableFieldSpec(field, {
        isPrimary: index === primaryIndex,
        executionContext: options?.executionContext,
        aiConfigMode: options?.aiConfigMode,
        linkStorageMode: options?.linkStorageMode,
      }).mapErr((error) => options?.mapFieldError?.(error, field) ?? error)
    );

    return sequence(specs);
  });
}

/**
 * Parse raw view inputs into view specifications.
 */
export function parseViewSpecs(
  rawViews?: ReadonlyArray<{ id?: string; type?: string; name?: string }>
): Result<ReadonlyArray<ITableViewSpec>, DomainError> {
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
      const viewIdResult: Result<ViewId | undefined, DomainError> = view.id
        ? ViewId.create(view.id).map((viewId) => viewId as ViewId | undefined)
        : ok<ViewId | undefined, DomainError>(undefined);
      return viewIdResult.andThen((viewId) => {
        return match(type)
          .with('grid', () => ok(new GridViewSpec(name, viewId) as ITableViewSpec))
          .with('kanban', () => ok(new KanbanViewSpec(name, viewId) as ITableViewSpec))
          .with('gallery', () => ok(new GalleryViewSpec(name, viewId) as ITableViewSpec))
          .with('calendar', () => ok(new CalendarViewSpec(name, viewId) as ITableViewSpec))
          .with('form', () => ok(new FormViewSpec(name, viewId) as ITableViewSpec))
          .with('plugin', () => ok(new PluginViewSpec(name, viewId) as ITableViewSpec))
          .otherwise(() => err(domainError.validation({ message: 'Unsupported view type' })));
      });
    });
  });

  return sequence(specs);
}

/**
 * Parse table input into structured components.
 */
export function parseTableInput(
  input: TableBuildInput,
  options?: TableInputParserOptions
): Result<ParsedTableInput, DomainError> {
  const tableIdResult: Result<TableId | undefined, DomainError> = input.tableId
    ? TableId.create(input.tableId)
    : ok<TableId | undefined, DomainError>(undefined);

  return BaseId.create(input.baseId).andThen((baseId) =>
    tableIdResult.andThen((tableId) =>
      TableName.create(input.name).andThen((tableName) =>
        parseFieldSpecs(input.fields, options).andThen((fieldSpecs) =>
          parseViewSpecs(input.views).map((viewSpecs) => ({
            baseId,
            tableId,
            tableName,
            fieldSpecs,
            viewSpecs,
          }))
        )
      )
    )
  );
}

/**
 * Build a Table domain object from parsed input.
 */
export function buildTableFromParsedInput(
  parsed: ParsedTableInput,
  options?: TableBuildOptions
): Result<Table, DomainError> {
  const builder = Table.builder().withBaseId(parsed.baseId).withName(parsed.tableName);

  if (parsed.tableId) {
    builder.withId(parsed.tableId);
  }

  for (const fieldSpec of parsed.fieldSpecs) {
    fieldSpec.applyTo(builder);
  }

  for (const viewSpec of parsed.viewSpecs) {
    viewSpec.applyTo(builder);
  }

  return builder.build(options).andThen((table) => {
    for (const fieldSpec of parsed.fieldSpecs) {
      if (!fieldSpec.applyPostBuild) continue;
      const postBuildResult = fieldSpec.applyPostBuild(table);
      if (postBuildResult.isErr()) {
        return err(postBuildResult.error);
      }
    }

    return ok(table);
  });
}

/**
 * Build a Table from raw input data.
 *
 * This is the main entry point for building a Table without using CreateTableCommand.
 * It handles parsing, validation, and Table construction in one call.
 */
export function buildTableFromInput(
  input: TableBuildInput,
  options?: TableBuildOptions & TableInputParserOptions
): Result<TableBuildResult, DomainError> {
  return parseTableInput(input, options).andThen((parsed) =>
    collectForeignTableReferences(parsed.fieldSpecs).andThen((foreignTableReferences) =>
      buildTableFromParsedInput(parsed, options).map((table) => ({
        table,
        fieldSpecs: parsed.fieldSpecs,
        foreignTableReferences,
      }))
    )
  );
}
