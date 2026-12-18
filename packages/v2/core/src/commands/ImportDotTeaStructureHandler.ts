import { remapFormulaSourceReferences } from '@teable/formula';
import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { FieldOperationPluginRunner } from '../application/services/FieldOperationPluginRunner';
import {
  collectFieldCreationSideEffects,
  type FieldOperationSideEffectPluginExecutionSet,
  prepareFieldOperationSideEffectPlugins,
} from '../application/services/FieldOperationSideEffectPluginSupport';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableCreationService } from '../application/services/TableCreationService';
import { TableOperationPluginRunner } from '../application/services/TableOperationPluginRunner';
import {
  beginTablesSchemaOperation,
  completeTablesSchemaOperation,
  failTablesSchemaOperation,
} from '../application/services/TableSchemaOperationLifecycleService';
import type { BaseId } from '../domain/base/BaseId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldId } from '../domain/table/fields/FieldId';
import { validateForeignTablesForFields } from '../domain/table/fields/ForeignTableRelatedField';
import { LookupField } from '../domain/table/fields/types/LookupField';
import { locateImportedSelectFieldOptionCountError } from '../domain/table/fields/types/SelectFieldOptionWriteConfig';
import type { LinkForeignTableReference } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { textConditionOperatorSchema } from '../domain/table/records/specs/RecordConditionOperators';
import type { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { ViewId } from '../domain/table/views/ViewId';
import { ViewQueryDefaults, viewRecordFilterSchema } from '../domain/table/views/ViewQueryDefaults';
import {
  canonicalViewSymbolOperator,
  viewSourceFilterSchema,
  type ViewSourceFilterDTO,
} from '../domain/table/views/ViewSourceFilter';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import * as DotTeaParserPort from '../ports/DotTeaParser';
import type { NormalizedDotTeaStructure } from '../ports/DotTeaParser';
import * as EventBusPort from '../ports/EventBus';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import { FieldOperationKind } from '../ports/FieldOperationPlugin';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import { TableOperationCreateManySource, TableOperationKind } from '../ports/TableOperationPlugin';
import * as TableRepositoryPort from '../ports/TableRepository';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import * as UnitOfWorkPort from '../ports/UnitOfWork';
import {
  isRecordFilterFieldReferenceValue,
  type RecordFilterNode,
} from '../queries/RecordFilterDto';
import type { ITableFieldInput } from '../schemas/field';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { ImportDotTeaStructureCommand } from './ImportDotTeaStructureCommand';
import { buildTableFromInput } from './TableInputParser';

const sequence = <T>(
  values: ReadonlyArray<Result<T, DomainError>>
): Result<ReadonlyArray<T>, DomainError> =>
  values.reduce<Result<ReadonlyArray<T>, DomainError>>(
    (acc, next) => acc.andThen((arr) => next.map((value) => [...arr, value])),
    ok([])
  );

const uniqueForeignTableReferences = (
  refs: ReadonlyArray<LinkForeignTableReference>
): ReadonlyArray<LinkForeignTableReference> => {
  const unique: LinkForeignTableReference[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const baseKey = ref.baseId ? ref.baseId.toString() : 'local';
    const key = `${baseKey}:${ref.foreignTableId.toString()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
};

const isInternalReference = (
  ref: LinkForeignTableReference,
  baseId: BaseId,
  internalTableIds: ReadonlySet<string>
): boolean => {
  if (ref.baseId && !ref.baseId.equals(baseId)) return false;
  return internalTableIds.has(ref.foreignTableId.toString());
};

const sortTablesByForeignDependencies = (
  tables: ReadonlyArray<Table>,
  referencesByTable: ReadonlyArray<ReadonlyArray<LinkForeignTableReference>>,
  baseId: BaseId,
  internalTableIds: ReadonlySet<string>
): ReadonlyArray<Table> => {
  const entries = tables.map((table, index) => ({
    table,
    id: table.id().toString(),
    references: referencesByTable[index] ?? [],
  }));
  const idToIndex = new Map(entries.map((entry, index) => [entry.id, index] as const));
  const dependents = entries.map(() => new Set<number>());
  const inDegree = entries.map(() => 0);

  entries.forEach((entry, index) => {
    for (const ref of entry.references) {
      if (!isInternalReference(ref, baseId, internalTableIds)) continue;
      const depIndex = idToIndex.get(ref.foreignTableId.toString());
      if (depIndex === undefined || depIndex === index) continue;
      if (dependents[depIndex]!.has(index)) continue;
      dependents[depIndex]!.add(index);
      inDegree[index]! += 1;
    }
  });

  const queue = entries
    .map((_, index) => (inDegree[index] === 0 ? index : -1))
    .filter((index) => index >= 0);
  const sorted: number[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);
    for (const dependent of dependents[current]!) {
      inDegree[dependent]!--;
      if (inDegree[dependent] === 0) {
        queue.push(dependent);
      }
    }
  }

  if (sorted.length !== entries.length) {
    return tables;
  }

  return sorted.map((index) => entries[index]!.table);
};

export class ImportDotTeaStructureResult {
  private constructor(
    readonly baseId: string,
    readonly tables: ReadonlyArray<{ id: string; name: string }>,
    readonly tableIdMap: Record<string, string>,
    readonly fieldIdMap: Record<string, string>,
    readonly viewIdMap: Record<string, string>
  ) {}

  static create(
    baseId: string,
    tables: ReadonlyArray<Table>,
    maps: {
      tableIdMap: Record<string, string>;
      fieldIdMap: Record<string, string>;
      viewIdMap: Record<string, string>;
    }
  ): ImportDotTeaStructureResult {
    return new ImportDotTeaStructureResult(
      baseId,
      tables.map((table) => ({
        id: table.id().toString(),
        name: table.name().toString(),
      })),
      maps.tableIdMap,
      maps.fieldIdMap,
      maps.viewIdMap
    );
  }
}

const replaceMappedIds = <T>(value: T, replacements: ReadonlyMap<string, string>): T => {
  if (value == null || replacements.size === 0) {
    return value;
  }

  let serialized = JSON.stringify(value);
  if (serialized == null) {
    return value;
  }

  for (const [sourceId, targetId] of replacements) {
    serialized = serialized.split(sourceId).join(targetId);
  }

  return JSON.parse(serialized) as T;
};

const remapFieldOptions = (
  field: DotTeaParserPort.NormalizedDotTeaField,
  ids: ReadonlyMap<string, string>
) => {
  if (field.type !== 'formula' || typeof field.options?.expression !== 'string') {
    return replaceMappedIds(field.options, ids);
  }
  const { expression, ...options } = field.options;
  return {
    ...replaceMappedIds(options, ids),
    expression: remapFormulaSourceReferences(expression, ids),
  };
};

type ImportedFilterNode = ViewSourceFilterDTO['filterSet'][number] | RecordFilterNode;
type ImportedFilterField = { id: string; type: string };

const remapViewFilter = (
  raw: unknown,
  sourceTableId: string | undefined,
  targetTableId: string,
  fields: ReadonlyMap<string, ImportedFilterField>
): Result<ViewQueryDefaults, DomainError> => {
  const schema =
    raw !== null && typeof raw === 'object' && 'filterSet' in raw
      ? viewSourceFilterSchema
      : viewRecordFilterSchema;
  const parsed = schema.safeParse(raw);
  if (!parsed.success || !parsed.data) {
    return err(domainError.validation({ message: 'Invalid dottea view filter' }));
  }

  // Only rewrite references on the parsed copy. Literal values can themselves look like IDs.
  const filter = parsed.data;
  const visit = (node: ImportedFilterNode): Result<boolean, DomainError> => {
    if ('not' in node) return visit(node.not);
    if ('filterSet' in node || 'items' in node) {
      const children: ImportedFilterNode[] = 'filterSet' in node ? node.filterSet : node.items;
      if (!children.length) return ok(true);
      let kept = 0;
      for (const child of children) {
        const result = visit(child);
        if (result.isErr()) return result;
        if (result.value) children[kept++] = child;
      }
      children.length = kept;
      return ok(kept > 0);
    }
    const field = fields.get(node.fieldId);
    if (!field) {
      return err(domainError.validation({ message: 'Unknown dottea view filter field' }));
    }
    node.fieldId = field.id;
    const value = node.value;
    if (isRecordFilterFieldReferenceValue(value)) {
      const reference = fields.get(value.fieldId);
      if (!reference || (value.tableId !== undefined && value.tableId !== sourceTableId)) {
        return err(
          domainError.validation({ message: 'Invalid dottea view filter field reference' })
        );
      }
      value.fieldId = reference.id;
      if (value.tableId !== undefined) value.tableId = targetTableId;
    }
    // Disconnected links and their computed dependents can arrive as plain text.
    // Even a shared operator like `is` cannot distinguish CSV false from a blank.
    if (field.type !== 'singleLineText') return ok(true);
    if (value != null && typeof value !== 'string' && !isRecordFilterFieldReferenceValue(value)) {
      return ok(false);
    }
    const operator =
      'isSymbol' in node && node.isSymbol
        ? canonicalViewSymbolOperator(node.operator)
        : node.operator;
    return ok(textConditionOperatorSchema.safeParse(operator).success);
  };
  const keep = visit(filter);
  if (keep.isErr()) return err(keep.error);
  if (!keep.value) return ok(ViewQueryDefaults.empty());
  return 'filterSet' in filter
    ? ViewQueryDefaults.create({}, { sourceFilter: filter })
    : ViewQueryDefaults.create({ filter });
};

const importableViewTypes: Record<string, true> = {
  grid: true,
  calendar: true,
  kanban: true,
  form: true,
  gallery: true,
};

// Reject invalid saved view filters before a destination base is created. The
// dottea parser drops plugin views' filters and unknown view types, so skip them
// here too; every other view filter must pass the same validation the handler runs.
export const validateDotTeaViewFilters = (
  tables: ReadonlyArray<DotTeaParserPort.DotTeaTableInput>
): Result<void, DomainError> => {
  for (const table of tables) {
    const views = (table.views ?? []).filter(
      (view) =>
        view.filter != null &&
        (view.type === undefined || importableViewTypes[view.type] === true)
    );
    if (!views.length) continue;
    const fields = new Map<string, ImportedFilterField>();
    for (const field of table.fields) {
      if (field.id) fields.set(field.id, { id: field.id, type: field.type });
    }
    for (const view of views) {
      const result = remapViewFilter(view.filter, table.id, table.id ?? '', fields);
      if (result.isErr()) return err(result.error);
    }
  }
  return ok(undefined);
};

@CommandHandler(ImportDotTeaStructureCommand)
@injectable()
export class ImportDotTeaStructureHandler implements ICommandHandler<
  ImportDotTeaStructureCommand,
  ImportDotTeaStructureResult
> {
  constructor(
    @inject(v2CoreTokens.dotTeaParser)
    private readonly dotTeaParser: DotTeaParserPort.IDotTeaParser,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: ForeignTableLoaderService,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableCreationService)
    private readonly tableCreationService: TableCreationService,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: EventBusPort.IEventBus,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.tableOperationPluginRunner)
    private readonly tableOperationPluginRunner: TableOperationPluginRunner = new TableOperationPluginRunner(
      [],
      new NoopLogger()
    ),
    @inject(v2CoreTokens.fieldOperationPluginRunner)
    private readonly fieldOperationPluginRunner: FieldOperationPluginRunner = new FieldOperationPluginRunner(
      [],
      new NoopLogger(),
      new DefaultTableMapper()
    )
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: ImportDotTeaStructureCommand
  ): Promise<Result<ImportDotTeaStructureResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ImportDotTeaStructureResult, DomainError>(async function* () {
      // Use parseNormalizedStructure() which handles v1→v2 conversion in dottea package
      const normalized = yield* await handler.dotTeaParser.parseNormalizedStructure(command.source);
      // Bases may contain only non-table resources (e.g. webhook workflows). Structure
      // import is then a no-op; callers restore extras (workflows/apps) separately.
      if (normalized.tables.length === 0) {
        return ok(
          ImportDotTeaStructureResult.create(command.baseId.toString(), [], {
            tableIdMap: {},
            fieldIdMap: {},
            viewIdMap: {},
          })
        );
      }

      const tableIdMap: Record<string, string> = {};
      const fieldIdMap: Record<string, string> = {};
      const viewIdMap: Record<string, string> = {};
      const viewQueryDefaults = new Map<string, ViewQueryDefaults>();
      const tablePlans: Array<{
        tableId: string;
        fieldIds: string[];
        viewIds: string[];
      }> = [];

      for (const table of normalized.tables) {
        const targetTableId = (yield* TableId.generate()).toString();
        if (table.id) {
          tableIdMap[table.id] = targetTableId;
        }

        const fieldIds: string[] = [];
        const filterFields = table.views?.some((view) => view.filter != null)
          ? new Map<string, ImportedFilterField>()
          : undefined;
        for (const field of table.fields) {
          const targetFieldId = (yield* FieldId.generate()).toString();
          fieldIds.push(targetFieldId);
          if (field.id) {
            fieldIdMap[field.id] = targetFieldId;
            filterFields?.set(field.id, { id: targetFieldId, type: field.type });
          }
        }

        const viewIds: string[] = [];
        for (const view of table.views ?? []) {
          const targetViewId = (yield* ViewId.generate()).toString();
          viewIds.push(targetViewId);
          if (view.id) {
            viewIdMap[view.id] = targetViewId;
          }
          if (filterFields && view.filter != null) {
            const defaults = yield* remapViewFilter(
              view.filter,
              table.id,
              targetTableId,
              filterFields
            );
            viewQueryDefaults.set(targetViewId, defaults);
          }
        }

        tablePlans.push({ tableId: targetTableId, fieldIds, viewIds });
      }

      const replacements = new Map<string, string>([
        ...(normalized.id ? ([[normalized.id, command.baseId.toString()]] as const) : []),
        ...Object.entries(tableIdMap),
        ...Object.entries(fieldIdMap),
        ...Object.entries(viewIdMap),
      ]);

      const remapped: NormalizedDotTeaStructure = {
        tables: normalized.tables.map((table, tableIndex) => {
          const tablePlan = tablePlans[tableIndex]!;
          return {
            ...table,
            id: tablePlan.tableId,
            fields: table.fields.map((field, fieldIndex) => ({
              ...field,
              id: tablePlan.fieldIds[fieldIndex]!,
              options: remapFieldOptions(field, replacements),
              config: replaceMappedIds(field.config, replacements),
              aiConfig: replaceMappedIds(field.aiConfig, replacements),
            })),
            views: table.views?.map((view, viewIndex) => ({
              ...view,
              id: tablePlan.viewIds[viewIndex]!,
            })),
          };
        }),
      };

      // Both ends are built separately during import. Give each reciprocal pair one
      // destination junction (manyMany) or one hosting FK column (oneOne) before the
      // field builders infer per-field storage.
      const manyMany = new Map<string, { tableId: string; options: Record<string, unknown> }>();
      const oneOne = new Map<string, { tableId: string; options: Record<string, unknown> }>();
      for (const table of remapped.tables) {
        for (const field of table.fields) {
          const options = field.options;
          if (!table.id || !field.id || field.type !== 'link' || options?.isOneWay) continue;
          if (options?.relationship === 'manyMany') {
            manyMany.set(field.id, { tableId: table.id, options });
          } else if (options?.relationship === 'oneOne') {
            oneOne.set(field.id, { tableId: table.id, options });
          }
        }
      }
      for (const [id, { tableId, options }] of manyMany) {
        const otherId = options.symmetricFieldId;
        if (typeof otherId !== 'string' || id >= otherId) continue;
        const other = manyMany.get(otherId);
        if (
          other?.options.symmetricFieldId !== id ||
          other.tableId !== options.foreignTableId ||
          other.options.foreignTableId !== tableId
        )
          continue;
        const junction = `${command.baseId.toString()}.junction_${id}_${otherId}`;
        Object.assign(options, {
          fkHostTableName: junction,
          selfKeyName: `__fk_${otherId}`,
          foreignKeyName: `__fk_${id}`,
        });
        Object.assign(other.options, {
          fkHostTableName: junction,
          selfKeyName: `__fk_${id}`,
          foreignKeyName: `__fk_${otherId}`,
        });
      }
      for (const [id, entry] of oneOne) {
        const otherId = entry.options.symmetricFieldId;
        if (typeof otherId !== 'string' || id >= otherId) continue;
        const other = oneOne.get(otherId);
        if (
          !other ||
          other.options.symmetricFieldId !== id ||
          other.tableId !== entry.options.foreignTableId ||
          other.options.foreignTableId !== entry.tableId
        ) {
          continue;
        }
        const entryIsHost =
          (entry.options.selfKeyName === '__id' && entry.options.foreignKeyName !== '__id') ||
          (other.options.foreignKeyName === '__id' && other.options.selfKeyName !== '__id');
        const otherIsHost =
          (other.options.selfKeyName === '__id' && other.options.foreignKeyName !== '__id') ||
          (entry.options.foreignKeyName === '__id' && entry.options.selfKeyName !== '__id');
        const [hostId, host, inverse] =
          otherIsHost && !entryIsHost ? [otherId, other, entry] : [id, entry, other];
        const fkHostTableName = `${command.baseId.toString()}.${host.tableId}`;
        Object.assign(host.options, {
          fkHostTableName,
          selfKeyName: '__id',
          foreignKeyName: `__fk_${hostId}`,
        });
        Object.assign(inverse.options, {
          fkHostTableName,
          selfKeyName: `__fk_${hostId}`,
          foreignKeyName: '__id',
        });
      }

      // Build tables directly using TableInputParser (no CreateTableCommand dependency)
      const totalTables = remapped.tables.length;
      const buildResults = yield* sequence(
        remapped.tables.map((table, tableIndex) => {
          const tableId = table.id ?? tablePlans[tableIndex]!.tableId;
          const tableName = table.name ?? `Table ${tableIndex + 1}`;

          command.onProgress?.({
            phase: 'table_structure_started',
            tableId,
            tableName,
            tableIndex: tableIndex + 1,
            totalTables,
          });

          return buildTableFromInput(
            {
              baseId: command.baseId.toString(),
              tableId,
              name: tableName,
              // Cast fields to ITableFieldInput[] - the normalized structure already has valid field types
              fields: table.fields.map((field) => ({
                id: field.id,
                dbFieldName: field.dbFieldName,
                type: field.type as ITableFieldInput['type'],
                name: field.name,
                description: field.description,
                aiConfig: field.aiConfig,
                isPrimary: field.isPrimary,
                notNull: field.notNull,
                unique: field.unique,
                options: field.options,
                config: field.config,
                cellValueType: field.cellValueType,
                isMultipleCellValue: field.isMultipleCellValue,
                ...(field.type === 'lookup' ? { legacyMultiplicityDerivation: true } : {}),
              })) as ITableFieldInput[],
              views: table.views?.map((view) => ({
                id: view.id,
                type: view.type,
                name: view.name,
              })),
            },
            {
              executionContext: context,
              viewQueryDefaults,
              // .tea rehydrate: same trusted boundary as DuplicateBaseHandler
              aiConfigMode: 'trustedRehydrate',
              mapFieldError: (error, field) =>
                field.name
                  ? locateImportedSelectFieldOptionCountError(error, {
                      tableName,
                      fieldName: field.name,
                    })
                  : error,
            }
          );
        })
      );

      // Extract tables and foreign references from build results
      const builtTables = buildResults.map((r) => r.table);
      const tablePluginExecution = yield* await handler.tableOperationPluginRunner.prepare({
        kind: TableOperationKind.createMany,
        executionContext: context,
        payload: {
          baseId: command.baseId,
          source: TableOperationCreateManySource.importDotTea,
          tables: builtTables.map((table) => ({
            baseId: command.baseId,
            tableName: table.name(),
            table,
            fieldCount: table.getFields().length,
            viewCount: table.views().length,
            recordCount: 0,
            viewNames: table.views().map((view) => view.name().toString()),
          })),
        },
        isTransactionBound: false,
      });
      yield* await tablePluginExecution.guard();

      const recordCountByTableId = Object.fromEntries(
        builtTables.map((table) => [table.id().toString(), 0])
      );
      const referencesByTable = buildResults.map((r) => r.foreignTableReferences);

      // Collect and filter foreign table references
      command.onProgress?.({
        phase: 'table_structure_validating',
      });
      const allReferences = uniqueForeignTableReferences(referencesByTable.flat());
      const internalTableIds = new Set(builtTables.map((t) => t.id().toString()));
      const externalReferences = allReferences.filter(
        (ref) => !isInternalReference(ref, command.baseId, internalTableIds)
      );

      // Load external/foreign tables
      const externalTables = yield* await handler.foreignTableLoaderService.load(context, {
        baseId: command.baseId,
        references: externalReferences,
      });

      // Validate foreign tables for all fields
      const foreignTables = [...externalTables, ...builtTables];
      const tablesForValidation = sortTablesByForeignDependencies(
        builtTables,
        referencesByTable,
        command.baseId,
        internalTableIds
      );
      for (const table of tablesForValidation) {
        yield* validateForeignTablesForFields(table.getFields(), {
          hostTable: table,
          foreignTables,
        });
      }
      const lookupEntries = tablesForValidation.flatMap((table) =>
        table
          .getFields()
          .filter((field): field is LookupField => field instanceof LookupField)
          .map((field) => ({ table, field }))
      );
      for (let pass = 0; pass < lookupEntries.length; pass++) {
        let changed = false;
        for (const { table, field } of lookupEntries) {
          if (field.recomputeLegacyMultiplicity({ hostTable: table, foreignTables })) {
            changed = true;
          }
        }
        if (!changed) break;
      }

      // `provisionData` creates the reciprocal field of every two-way Link on the
      // table it points at. Structure normalization already drops a Link whose
      // target is not part of the archive, but the handler must not depend on that
      // to keep foreign schema untouched: authorize the planned side effects
      // exactly as a normal field schema mutation is authorized.
      const domainContext = ExecutionContextPort.getDomainContext(context);
      const sideEffectPluginExecutions: FieldOperationSideEffectPluginExecutionSet[] = [];
      for (const table of tablesForValidation) {
        const plannedSideEffects = yield* collectFieldCreationSideEffects(
          table,
          table.getFields(),
          foreignTables,
          domainContext
        );
        const execution = yield* await prepareFieldOperationSideEffectPlugins({
          runner: handler.fieldOperationPluginRunner,
          executionContext: context,
          sourceOperation: FieldOperationKind.create,
          sourceTable: table,
          foreignTables,
          domainContext,
          sideEffects: plannedSideEffects,
        });
        yield* await execution.guard();
        sideEffectPluginExecutions.push(execution);
      }

      // Execute table creation using TableCreationService
      command.onProgress?.({
        phase: 'table_structure_committing',
      });
      const persistedTables = yield* await handler.unitOfWork.withTransaction(
        context,
        async (metaTransactionContext) =>
          safeTry<ReadonlyArray<Table>, DomainError>(async function* () {
            for (const execution of sideEffectPluginExecutions) {
              yield* await execution.beforePersist(metaTransactionContext);
            }
            const metadataResult = yield* await handler.tableCreationService.persistMetadata(
              metaTransactionContext,
              {
                baseId: command.baseId,
                tables: builtTables,
                externalTables,
                referencesByTable,
              }
            );
            yield* await beginTablesSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              metaTransactionContext,
              metadataResult.persistedTables,
              {
                type: 'table.import',
                payload: {
                  baseId: command.baseId.toString(),
                  source: 'dottea',
                  recordCountByTableId,
                },
              }
            );
            return ok(metadataResult.persistedTables);
          }),
        { scope: 'meta' }
      );

      const provisionResult = await handler.unitOfWork.withTransaction(
        context,
        async (dataTransactionContext) =>
          handler.tableCreationService.provisionData(dataTransactionContext, {
            baseId: command.baseId,
            tables: builtTables,
            externalTables,
            referencesByTable,
            persistedTables,
          }),
        { scope: 'data' }
      );
      if (provisionResult.isErr()) {
        yield* await failTablesSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          context,
          persistedTables,
          {
            lastError: provisionResult.error.message,
            type: 'table.import',
            payload: {
              baseId: command.baseId.toString(),
              source: 'dottea',
              recordCountByTableId,
            },
          }
        );
        return err(provisionResult.error);
      }

      yield* await completeTablesSchemaOperation(
        handler.unitOfWork,
        handler.tableRepository,
        context,
        persistedTables,
        { type: 'table.import', publishActorStorageVersion: 1 }
      );

      // Build and publish events
      const hostEvents = [...builtTables, ...provisionResult.value.persistedTables].flatMap(
        (table) => table.pullDomainEvents()
      );
      const events = [...hostEvents, ...provisionResult.value.sideEffectEvents];
      yield* await handler.eventBus.publishMany(context, events);
      for (const execution of sideEffectPluginExecutions) {
        await execution.afterCommit();
      }

      const resultTables = provisionResult.value.persistedTables.map(
        (table) => provisionResult.value.tableState.get(table.id().toString()) ?? table
      );

      resultTables.forEach((table, tableIndex) => {
        command.onProgress?.({
          phase: 'table_structure_done',
          tableId: table.id().toString(),
          tableName: table.name().toString(),
          tableIndex: tableIndex + 1,
          totalTables,
        });
      });

      return ok(
        ImportDotTeaStructureResult.create(command.baseId.toString(), resultTables, {
          tableIdMap,
          fieldIdMap,
          viewIdMap,
        })
      );
    });
  }
}
