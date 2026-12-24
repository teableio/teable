import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { ImportCsvColumn } from '../../commands/ImportCsvCommand';
import { toAsyncIterable } from '../../commands/shared/toAsyncIterable';
import type { BaseId } from '../../domain/base/BaseId';
import type { DomainError } from '../../domain/shared/DomainError';
import { domainError } from '../../domain/shared/DomainError';
import { generateUuid } from '../../domain/shared/IdGenerator';
import { tableDataSafetyLimitErrors } from '../../domain/shared/TableDataSafetyLimits';
import { createUniqueNamer } from '../../domain/shared/uniqueName';
import type { RecordValuesDTO } from '../../domain/table/events/RecordFieldValuesDTO';
import { RecordsBatchCreated } from '../../domain/table/events/RecordsBatchCreated';
import { TableImportCompleted } from '../../domain/table/events/TableImportCompleted';
import { FieldName } from '../../domain/table/fields/FieldName';
import type { TableRecord } from '../../domain/table/records/TableRecord';
import { Table } from '../../domain/table/Table';
import { TableName } from '../../domain/table/TableName';
import type { CsvParseResult } from '../../ports/CsvParser';
import { NoopLogger } from '../../ports/defaults/NoopLogger';
import type {
  DomainEventSummary,
  IDomainWriteEventWriter,
  IDomainWriteTransaction,
} from '../../ports/DomainWriteTransaction';
import { getUnitOfWorkTransaction } from '../../ports/ExecutionContext';
import type * as ExecutionContextPort from '../../ports/ExecutionContext';
import type { IImportDiagnostics, IImportProgress } from '../../ports/import/IImportSource';
import { DefaultTableMapper } from '../../ports/mappers/defaults/DefaultTableMapper';
import {
  RecordWriteOperationKind,
  type RecordWriteFieldValues,
} from '../../ports/RecordWritePlugin';
import { TableOperationKind } from '../../ports/TableOperationPlugin';
import type * as TableRecordRepositoryPort from '../../ports/TableRecordRepository';
import type * as TableRepositoryPort from '../../ports/TableRepository';
import type * as TableSchemaRepositoryPort from '../../ports/TableSchemaRepository';
import type * as UnitOfWorkPort from '../../ports/UnitOfWork';
import { toImportWriteError } from './importSourceErrors';
import type { RecordWritePluginExecution } from './RecordWritePluginRunner';
import { RecordWritePluginRunner } from './RecordWritePluginRunner';
import { withCreatedTableActorStorage } from './TableCreationService';
import type { TableOperationPluginExecution } from './TableOperationPluginRunner';
import { TableOperationPluginRunner } from './TableOperationPluginRunner';
import { ImportDiagnosticsCollector } from './ImportDiagnosticsCollector';
import {
  abandonTableSchemaOperation,
  beginTableSchemaOperation,
  completeTableSchemaOperation,
  failTableSchemaOperation,
} from './TableSchemaOperationLifecycleService';

type ChunkPluginOptions = {
  readonly table: Table;
  readonly batchSize: number;
  readonly operationId: string;
  readonly totalRecordCount: number;
  readonly events: IDomainWriteEventWriter;
  readonly tablePluginExecution: TableOperationPluginExecution;
};

type InferredCsvFieldType = 'checkbox' | 'number' | 'date' | 'longText' | 'singleLineText';

type ResolvedImportColumn = {
  readonly name: string;
  readonly sourceColumnIndex: number;
  readonly type: InferredCsvFieldType;
};

const csvInferenceSampleSize = 500;
const inferredCsvFieldTypeOrder: InferredCsvFieldType[] = [
  'checkbox',
  'number',
  'date',
  'longText',
  'singleLineText',
];
const dateFormatPatterns: RegExp[] = [
  /^\d{4}-\d{2}-\d{2}$/,
  /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?$/,
  /^\d{4}-\d{2}-\d{2}T\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})?$/,
  /^\d{1,2}-\d{1,2}-\d{4}$/,
  /^\d{4}\/\d{1,2}\/\d{1,2}$/,
  /^\d{1,2}\/\d{1,2}\/\d{4}$/,
  /^\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?$/,
];
const reasonableYearMin = 1;
const reasonableYearMax = 9999;

const tableRecordToRecordWriteFieldValues = (record: TableRecord): RecordWriteFieldValues =>
  new Map(
    record
      .fields()
      .entries()
      .map((entry) => [entry.fieldId.toString(), entry.value.toValue()] as const)
  );

export type TabularImportSource = 'csv' | 'excel';

export type ImportTabularTableInput = {
  readonly baseId: BaseId;
  readonly tableName: TableName | undefined;
  readonly importData: boolean;
  readonly batchSize: number;
  readonly maxRowCount: number | undefined;
  readonly columns: ReadonlyArray<ImportCsvColumn> | undefined;
  readonly parseResult: CsvParseResult;
  readonly source: TabularImportSource;
  readonly onProgress?: (progress: IImportProgress) => void;
  /**
   * When set, a row-count cap stops inserting further rows instead of failing
   * the whole table. Used by multi-sheet Excel import so later worksheets still run.
   */
  readonly truncateOnRowLimit?: boolean;
};

/**
 * Result of creating a table from a parsed tabular import source.
 */
export class ImportTabularTableResult {
  private constructor(
    readonly table: Table,
    readonly totalImported: number,
    readonly events: ReadonlyArray<DomainEventSummary>,
    readonly diagnostics?: IImportDiagnostics
  ) {}

  static create(
    table: Table,
    totalImported: number,
    events: ReadonlyArray<DomainEventSummary>,
    diagnostics?: IImportDiagnostics
  ): ImportTabularTableResult {
    return new ImportTabularTableResult(table, totalImported, events, diagnostics);
  }
}

/** Gives the columns of one imported table unique names. */
export const createImportNamer = (): ((name: string) => string) => {
  const toUniqueName = createUniqueNamer([], { keepsNumbers: true });
  return (name) => toUniqueName(name.trim() || 'Field');
};

/**
 * Shared create-table import workflow for parsed CSV/Excel rows.
 */
export class ImportTabularTableService {
  constructor(
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    private readonly tableSchemaRepository: TableSchemaRepositoryPort.ITableSchemaRepository,
    private readonly tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    private readonly domainWriteTransaction: IDomainWriteTransaction,
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    private readonly recordWritePluginRunner: RecordWritePluginRunner = new RecordWritePluginRunner(
      [],
      new NoopLogger(),
      new DefaultTableMapper()
    ),
    private readonly tableOperationPluginRunner: TableOperationPluginRunner = new TableOperationPluginRunner(
      [],
      new NoopLogger()
    )
  ) {}

  async import(
    context: ExecutionContextPort.IExecutionContext,
    command: ImportTabularTableInput
  ): Promise<Result<ImportTabularTableResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const iterator = (command.parseResult.rowsAsync ?? toAsyncIterable(command.parseResult.rows))[
      Symbol.asyncIterator
    ]();
    try {
      return await safeTry<ImportTabularTableResult, DomainError>(async function* () {
        const parseResult = command.parseResult;
        const diagnostics = new ImportDiagnosticsCollector();
        const sampledRows = await handler.sampleAsyncRows(iterator, csvInferenceSampleSize);
        const inferenceRows = sampledRows.sampleRows;
        const rowsAsync = sampledRows.rowsAsync;
        const knownRowCount =
          parseResult.rowCount ??
          (sampledRows.exhausted ? sampledRows.sampleRows.length : undefined);
        const source = command.source;
        const emptyColumnsCode = source === 'excel' ? 'import.excel.no_columns' : 'csv.no_columns';
        const emptyColumnsMessage =
          source === 'excel' ? 'Excel sheet has no columns' : 'CSV file has no columns';

        if (parseResult.headers.length === 0) {
          return err(
            domainError.validation({
              message: emptyColumnsMessage,
              code: emptyColumnsCode,
              localization: {
                i18nKey:
                  source === 'excel'
                    ? 'httpErrors.import.excelSheetNoColumns'
                    : 'httpErrors.import.csvNoColumns',
              },
            })
          );
        }

        const tableName =
          command.tableName ??
          (yield* TableName.create(
            `Import_${new Date().toISOString().slice(0, 19).replace(/[:-]/g, '')}`
          ));

        const importColumns = yield* handler.resolveImportColumns(
          parseResult.headers,
          inferenceRows,
          command.columns
        );
        const table = yield* handler.buildTableFromColumns(
          command.baseId,
          tableName,
          importColumns
        );
        const tablePluginExecution = yield* await handler.tableOperationPluginRunner.prepare({
          kind: TableOperationKind.importCsv,
          executionContext: context,
          payload: {
            baseId: command.baseId,
            tableName,
            table,
            fieldCount: table.getFields().length,
            viewCount: table.views().length,
            recordCount: !command.importData
              ? 0
              : knownRowCount === undefined
                ? undefined
                : capImportRecordCount(knownRowCount, command.maxRowCount),
          },
          isTransactionBound: false,
        });
        yield* await tablePluginExecution.guard();

        const receiptId = generateUuid();
        const idempotencyKey = `table.import:${receiptId}`;
        const receiptPayload = {
          source,
          durableSource: false,
          receiptId,
          tableName: table.name().toString(),
        };
        const persistedTable = yield* await handler.unitOfWork.withTransaction(
          context,
          async (metaTransactionContext) =>
            safeTry<Table, DomainError>(async function* () {
              const persistedTable = yield* await handler.tableRepository.insert(
                metaTransactionContext,
                table
              );
              yield* await beginTableSchemaOperation(
                handler.unitOfWork,
                handler.tableRepository,
                metaTransactionContext,
                persistedTable,
                {
                  type: 'table.import',
                  idempotencyKey,
                  payload: receiptPayload,
                }
              );
              return ok(persistedTable);
            }),
          { scope: 'meta' }
        );

        const publishReady = (publicationContext: ExecutionContextPort.IExecutionContext) =>
          completeTableSchemaOperation(
            handler.unitOfWork,
            handler.tableRepository,
            publicationContext,
            persistedTable,
            {
              type: 'table.import',
              idempotencyKey,
              publishActorStorageVersion: 1,
              payload: receiptPayload,
            }
          );
        let readyStagedWithData = false;
        const importResult = await handler.domainWriteTransaction.executeStream(
          {
            ...context,
            operationAttribution: {
              ...context.operationAttribution,
              attributes: {
                ...context.operationAttribution.attributes,
                'import.receiptId': receiptId,
              },
            },
          },
          async (dataTransactionContext, events) => {
            const result = await safeTry(async function* () {
              yield* await handler.tableSchemaRepository.insert(
                dataTransactionContext,
                persistedTable
              );
              const createdTable = yield* withCreatedTableActorStorage(persistedTable);
              yield* await events.append(
                [...table.pullDomainEvents(), ...createdTable.pullDomainEvents()],
                [createdTable]
              );
              if (!command.importData) {
                return ok({ table: createdTable, totalImported: 0 });
              }

              // Record-write plugins require a count; unknown streams expose only the
              // observed lower bound, while table limits are checked cumulatively below.
              const totalRecordCount = capImportRecordCount(
                knownRowCount ?? sampledRows.sampleRows.length,
                command.maxRowCount
              );
              command.onProgress?.({
                phase: 'inserting',
                processedRows: 0,
                currentBatch: 0,
                totalRows: knownRowCount,
              });
              const operationId = `import-${source}:${persistedTable.id().toString()}`;
              const pluginExecution = yield* await handler.recordWritePluginRunner.prepare({
                kind: RecordWriteOperationKind.createStream,
                executionContext: dataTransactionContext,
                table: createdTable,
                payload: {
                  recordsFieldValues: [],
                  batchSize: command.batchSize,
                  recordCount: totalRecordCount,
                },
                orchestration: {
                  mode: 'stream',
                  scope: 'operation',
                  operationId,
                  totalRecordCount,
                },
                isTransactionBound: true,
              });
              yield* await pluginExecution.guard();

              const exceedsRowLimit =
                command.maxRowCount !== undefined &&
                (sampledRows.sampleRows.length > command.maxRowCount ||
                  (knownRowCount !== undefined && knownRowCount > command.maxRowCount));
              if (exceedsRowLimit && !command.truncateOnRowLimit) {
                return err(
                  domainError.validation({
                    code: tableDataSafetyLimitErrors.rowsPerTableMax.code,
                    message: `Exceed max row limit: ${command.maxRowCount}`,
                    details: {
                      max: command.maxRowCount,
                      maxRowCount: command.maxRowCount,
                      rowCount: Math.max(sampledRows.sampleRows.length, knownRowCount ?? 0),
                    },
                    localization: {
                      i18nKey: tableDataSafetyLimitErrors.rowsPerTableMax.i18nKey,
                      context: { max: command.maxRowCount },
                    },
                  })
                );
              }

              const fieldIdMap = handler.buildFieldIdMap(
                createdTable,
                parseResult.headers,
                importColumns
              );
              let currentSourceRowNumber = parseResult.firstDataRowNumber ?? 2;
              const recordsIterable = handler.createRecordsIterableAsync(
                rowsAsync,
                fieldIdMap,
                command.maxRowCount,
                command.truncateOnRowLimit === true,
                parseResult,
                (rowNumber) => {
                  currentSourceRowNumber = rowNumber;
                }
              );
              const batchGenerator = createdTable.createRecordsStreamAsync(recordsIterable, {
                batchSize: command.batchSize,
                typecast: true,
                emitRecordCreatedEvents: false,
                recordValidation: {
                  onInvalidDate: (_index, field) =>
                    diagnostics.invalidDate(currentSourceRowNumber, field),
                  onInvalidRecord: (_index, error) =>
                    diagnostics.invalidRow(currentSourceRowNumber, error),
                },
              });

              const insertResult = yield* (
                await handler.tableRecordRepository.insertManyStream(
                  dataTransactionContext,
                  createdTable,
                  handler.consumeBatchesAsync(
                    batchGenerator,
                    pluginExecution,
                    dataTransactionContext,
                    {
                      table: createdTable,
                      batchSize: command.batchSize,
                      operationId,
                      totalRecordCount,
                      events,
                      tablePluginExecution,
                    }
                  ),
                  {
                    deferComputedUpdates: true,
                    enqueueDeferredComputedUpdates: true,
                    onBatchInserted: (progress) => {
                      command.onProgress?.({
                        phase: 'inserting',
                        processedRows: progress.totalInserted,
                        currentBatch: progress.batchIndex + 1,
                        totalRows: knownRowCount,
                      });
                    },
                  }
                )
              ).mapErr(toImportWriteError);

              return ok({ table: createdTable, totalImported: insertResult.totalInserted });
            });
            if (result.isErr()) return result;
            const dataTx = getUnitOfWorkTransaction(dataTransactionContext, 'data');
            if (dataTx && dataTx === getUnitOfWorkTransaction(dataTransactionContext, 'meta')) {
              // The same commit now publishes the exact table whose complete import,
              // projections and journal are written by this transaction.
              const publication = await publishReady(dataTransactionContext);
              if (publication.isErr()) return err(publication.error);
              readyStagedWithData = true;
            }
            const receipt = await events.append([
              new TableImportCompleted(persistedTable.baseId(), persistedTable.id(), receiptId),
            ]);
            if (receipt.isErr()) return err(receipt.error);
            return result;
          },
          {
            scope: 'data',
            finalizeAfterCommit: (committedContext) =>
              readyStagedWithData ? Promise.resolve(ok(undefined)) : publishReady(committedContext),
          }
        );
        if (importResult.isErr()) {
          if (importResult.error.code === 'import.commit_outcome_unknown') {
            return err(importResult.error);
          }
          // The data-phase transaction (physical table + rows) rolled back, so
          // drop the meta rows committed in the meta phase as well — otherwise a
          // ghost table (meta without storage) stays visible in table lists.
          const cleanupResult = await handler.unitOfWork.withTransaction(
            context,
            async (metaTransactionContext) =>
              handler.tableRepository.delete(metaTransactionContext, persistedTable, {
                mode: 'permanent',
              }),
            { scope: 'meta' }
          );
          if (cleanupResult.isErr()) {
            // Could not remove the meta — fall back to the error provision state
            // so ready-only queries still filter the table out.
            yield* await failTableSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              context,
              persistedTable,
              {
                lastError: importResult.error.message,
                type: 'table.import',
                idempotencyKey,
                payload: {
                  source,
                  durableSource: false,
                },
              }
            );
          } else {
            // Successful cleanup still leaves the pending table.import row. If it
            // stays pending, the schema-operation runner claims it after the stale
            // window and fails with "Only structure-only DotTea imports can be
            // repaired automatically" even though the original CSV error is gone.
            yield* await abandonTableSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              context,
              persistedTable,
              {
                lastError: importResult.error.message,
                type: 'table.import',
                idempotencyKey,
                payload: {
                  source,
                  durableSource: false,
                },
              }
            );
          }
          return err(importResult.error);
        }

        // This is a committed data phase, not a rollback. Keep metadata and records intact
        // when the independent ready-state transition fails, and expose that distinction.
        if (importResult.value.finalizationError) {
          const failure = importResult.value.finalizationError;
          return err(
            domainError.infrastructure({
              code: failure.code,
              message: failure.message,
              tags: failure.tags,
              details: {
                ...failure.details,
                committed: true,
                tableId: persistedTable.id().toString(),
              },
              cause: failure,
            })
          );
        }

        const finalDiagnostics = diagnostics.snapshot();
        command.onProgress?.({
          phase: 'completed',
          processedRows: importResult.value.value.totalImported,
          currentBatch: 0,
          totalRows: importResult.value.value.totalImported,
          diagnostics: finalDiagnostics,
        });

        return ok(
          ImportTabularTableResult.create(
            importResult.value.value.table,
            importResult.value.value.totalImported,
            importResult.value.events,
            finalDiagnostics
          )
        );
      });
    } catch (error) {
      return err(domainError.fromUnknown(error));
    } finally {
      await iterator.return?.();
    }
  }

  private resolveImportColumns(
    headers: ReadonlyArray<string>,
    sampleRows: ReadonlyArray<Record<string, string>>,
    columns: ReadonlyArray<ImportCsvColumn> | undefined
  ): Result<ReadonlyArray<ResolvedImportColumn>, DomainError> {
    const fieldTypes = this.inferFieldTypes(headers, sampleRows);

    if (!columns?.length) {
      return ok(
        headers.map((header, index) => ({
          name: header || `Column_${index + 1}`,
          sourceColumnIndex: index,
          type: fieldTypes[index] ?? 'singleLineText',
        }))
      );
    }

    const resolvedColumns: ResolvedImportColumn[] = [];
    for (const column of columns) {
      if (column.sourceColumnIndex < 0 || column.sourceColumnIndex >= headers.length) {
        return err(
          domainError.validation({
            code: 'import.column_index_out_of_range',
            message: `Column index ${column.sourceColumnIndex} is out of range`,
            localization: {
              i18nKey: 'httpErrors.import.columnIndexOutOfRange',
              context: { index: column.sourceColumnIndex + 1, count: headers.length },
            },
            details: {
              sourceColumnIndex: column.sourceColumnIndex,
              columnCount: headers.length,
            },
          })
        );
      }

      const fallbackName = `Column_${column.sourceColumnIndex + 1}`;
      resolvedColumns.push({
        name: column.name || headers[column.sourceColumnIndex] || fallbackName,
        sourceColumnIndex: column.sourceColumnIndex,
        type:
          this.resolveFieldType(column.type) ??
          fieldTypes[column.sourceColumnIndex] ??
          'singleLineText',
      });
    }

    return ok(resolvedColumns);
  }

  /**
   * 从导入列定义构建表。
   */
  private buildTableFromColumns(
    baseId: BaseId,
    tableName: TableName,
    columns: ReadonlyArray<ResolvedImportColumn>
  ): Result<Table, DomainError> {
    const builder = Table.builder().withBaseId(baseId).withName(tableName);
    const toFieldName = createImportNamer();

    for (let i = 0; i < columns.length; i++) {
      const column = columns[i];
      const fieldNameResult = FieldName.create(toFieldName(column.name));
      if (fieldNameResult.isErr()) {
        return err(fieldNameResult.error);
      }

      const fieldBuilder = this.createFieldBuilder(builder, column.type).withName(
        fieldNameResult.value
      );

      // 第一列设为主键
      if (i === 0) {
        fieldBuilder.primary();
      }

      fieldBuilder.done();
    }

    // 添加默认 Grid 视图
    builder.view().defaultGrid().done();

    return builder.build();
  }

  private inferFieldTypes(
    headers: ReadonlyArray<string>,
    sampleRows: ReadonlyArray<Record<string, string>>
  ): InferredCsvFieldType[] {
    // Rows hold only the cells their source stores, so visit those and not every header.
    const valuesByHeader = new Map<string, string[]>();
    for (const row of sampleRows) {
      for (const [header, value] of Object.entries(row)) {
        if (value == null || value === '') continue;
        const values = valuesByHeader.get(header);
        if (values) values.push(value);
        else valuesByHeader.set(header, [value]);
      }
    }
    return headers.map((header) => this.inferFieldType(valuesByHeader.get(header) ?? []));
  }

  private inferFieldType(values: ReadonlyArray<string>): InferredCsvFieldType {
    if (values.length === 0) {
      return 'singleLineText';
    }

    let candidates = [...inferredCsvFieldTypeOrder];
    for (const value of values) {
      if (candidates.length <= 1) {
        break;
      }

      if (this.matchesInferredType(value, 'longText')) {
        candidates = ['longText'];
        break;
      }

      candidates = candidates.filter((type) => this.matchesInferredType(value, type));
    }

    return candidates[0] ?? 'singleLineText';
  }

  private matchesInferredType(value: string, type: InferredCsvFieldType): boolean {
    switch (type) {
      case 'checkbox':
        return value.toLowerCase() === 'true' || value.toLowerCase() === 'false';
      case 'number':
        return value.trim() !== '' && !Number.isNaN(Number(value));
      case 'date':
        return this.isValidImportDate(value);
      case 'longText':
        return /\n/.test(value);
      case 'singleLineText':
        return true;
    }
  }

  private isValidImportDate(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed || !dateFormatPatterns.some((pattern) => pattern.test(trimmed))) {
      return false;
    }

    const date = new Date(value);
    if (date.toString() === 'Invalid Date') {
      return false;
    }

    const year = date.getFullYear();
    return year >= reasonableYearMin && year <= reasonableYearMax;
  }

  private createFieldBuilder(
    builder: ReturnType<typeof Table.builder>,
    type: InferredCsvFieldType
  ) {
    switch (type) {
      case 'checkbox':
        return builder.field().checkbox();
      case 'number':
        return builder.field().number();
      case 'date':
        return builder.field().date();
      case 'longText':
        return builder.field().longText();
      case 'singleLineText':
        return builder.field().singleLineText();
    }
  }

  private resolveFieldType(type: string | undefined): InferredCsvFieldType | undefined {
    switch (type) {
      case 'checkbox':
      case 'number':
      case 'date':
      case 'longText':
      case 'singleLineText':
        return type;
      default:
        return undefined;
    }
  }

  /**
   * 构建字段 ID 映射（CSV 列名 → 字段 ID）
   */
  private buildFieldIdMap(
    table: Table,
    headers: ReadonlyArray<string>,
    columns: ReadonlyArray<ResolvedImportColumn>
  ): Map<string, string> {
    const fields = table.getFields();
    const map = new Map<string, string>();

    // 按导入列定义匹配，保留 sourceColumnIndex 指向的源列。
    for (let i = 0; i < columns.length && i < fields.length; i++) {
      const header = headers[columns[i].sourceColumnIndex];
      const field = fields[i];
      map.set(header, field.id().toString());
    }

    return map;
  }

  /**
   * 消费异步批次生成器，解包 Result
   */
  private async *consumeBatchesAsync(
    generator: AsyncGenerator<Result<ReadonlyArray<TableRecord>, DomainError>>,
    pluginExecution: RecordWritePluginExecution,
    transactionContext: ExecutionContextPort.IExecutionContext,
    options: ChunkPluginOptions
  ): AsyncGenerator<ReadonlyArray<TableRecord>> {
    let chunkIndex = 0;
    let recordCount = 0;
    for await (const batchResult of generator) {
      if (batchResult.isErr()) {
        throw batchResult.error;
      }
      recordCount += batchResult.value.length;
      const tableGuardResult = await options.tablePluginExecution.guardImportRecordCount(
        recordCount,
        transactionContext
      );
      if (tableGuardResult.isErr()) {
        throw tableGuardResult.error;
      }
      const chunkPluginExecution = await this.prepareChunkPluginExecution(
        transactionContext,
        pluginExecution,
        batchResult.value,
        {
          ...options,
          chunkIndex,
        }
      );
      if (chunkPluginExecution.isErr()) {
        throw chunkPluginExecution.error;
      }
      const beforePersistResult =
        await chunkPluginExecution.value.beforePersist(transactionContext);
      if (beforePersistResult.isErr()) {
        throw beforePersistResult.error;
      }
      yield batchResult.value;
      const appended = await this.addRecordsBatchCreatedEvent(batchResult.value, {
        ...options,
        chunkIndex,
      });
      if (appended.isErr()) throw appended.error;
      chunkIndex += 1;
    }
  }

  private async addRecordsBatchCreatedEvent(
    records: ReadonlyArray<TableRecord>,
    options: ChunkPluginOptions & { chunkIndex: number }
  ): Promise<Result<void, DomainError>> {
    const eventRecords = this.toEventRecords(records);
    if (eventRecords.length === 0) return ok(undefined);
    return options.events.append(
      [
        RecordsBatchCreated.create({
          tableId: options.table.id(),
          baseId: options.table.baseId(),
          records: eventRecords,
          source: { type: 'import' },
          orchestration: {
            operationId: options.operationId,
            totalRecordCount: options.totalRecordCount,
            totalChunkCount: 0,
            chunkIndex: options.chunkIndex,
            scope: 'chunk',
          },
        }),
      ],
      [options.table]
    );
  }

  private toEventRecords(records: ReadonlyArray<TableRecord>): ReadonlyArray<RecordValuesDTO> {
    return records.map((record) => ({
      recordId: record.id().toString(),
      fields: record
        .fields()
        .entries()
        .map((entry) => ({
          fieldId: entry.fieldId.toString(),
          value: entry.value.toValue(),
        })),
    }));
  }

  private async prepareChunkPluginExecution(
    transactionContext: ExecutionContextPort.IExecutionContext,
    previousExecution: RecordWritePluginExecution,
    records: ReadonlyArray<TableRecord>,
    options: ChunkPluginOptions & { chunkIndex: number }
  ): Promise<Result<RecordWritePluginExecution, DomainError>> {
    const recordsFieldValues = records.map(tableRecordToRecordWriteFieldValues);
    const result = await this.recordWritePluginRunner.prepare(
      {
        kind: RecordWriteOperationKind.createStream,
        executionContext: transactionContext,
        table: options.table,
        payload: {
          recordsFieldValues,
          batchSize: options.batchSize,
          recordCount: records.length,
        },
        orchestration: {
          mode: 'stream',
          scope: 'chunk',
          operationId: options.operationId,
          totalRecordCount: options.totalRecordCount,
          chunkIndex: options.chunkIndex,
        },
        isTransactionBound: true,
      },
      { previousExecution }
    );
    if (result.isErr()) {
      return err(result.error);
    }

    const guardResult = await result.value.guard();
    if (guardResult.isErr()) {
      return err(guardResult.error);
    }

    return ok(result.value);
  }

  private async sampleAsyncRows(
    iterator: AsyncIterator<Record<string, string>>,
    sampleSize: number
  ): Promise<{
    sampleRows: ReadonlyArray<Record<string, string>>;
    rowsAsync: AsyncIterable<Record<string, string>>;
    exhausted: boolean;
  }> {
    const sampleRows: Record<string, string>[] = [];
    let exhausted = false;

    while (sampleRows.length < sampleSize) {
      const next = await iterator.next();
      if (next.done) {
        exhausted = true;
        break;
      }
      sampleRows.push(next.value);
    }

    return {
      sampleRows,
      rowsAsync: this.prependRows(sampleRows, iterator),
      exhausted,
    };
  }

  private async *prependRows(
    rows: ReadonlyArray<Record<string, string>>,
    iterator: AsyncIterator<Record<string, string>>
  ): AsyncIterable<Record<string, string>> {
    try {
      for (const row of rows) {
        yield row;
      }

      while (true) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  }

  /**
   * 将 CSV 行异步迭代器转换为记录字段值的 AsyncIterable
   */
  private async *createRecordsIterableAsync(
    rows: AsyncIterable<Record<string, string>>,
    fieldIdMap: Map<string, string>,
    maxRowCount?: number,
    truncateOnRowLimit = false,
    parseResult?: CsvParseResult,
    onSourceRow?: (rowNumber: number) => void
  ): AsyncIterable<ReadonlyMap<string, unknown>> {
    let rowCount = 0;
    for await (const row of rows) {
      rowCount += 1;
      onSourceRow?.(
        parseResult?.getSourceRowNumber?.(row) ??
          rowCount + (parseResult?.firstDataRowNumber ?? 2) - 1
      );
      if (maxRowCount !== undefined && rowCount > maxRowCount) {
        if (truncateOnRowLimit) {
          return;
        }
        throw domainError.validation({
          code: tableDataSafetyLimitErrors.rowsPerTableMax.code,
          message: `Exceed max row limit: ${maxRowCount}`,
          details: {
            max: maxRowCount,
            maxRowCount,
            rowCount,
          },
          localization: {
            i18nKey: tableDataSafetyLimitErrors.rowsPerTableMax.i18nKey,
            context: { max: maxRowCount },
          },
        });
      }

      const fieldValues = new Map<string, unknown>();

      for (const [csvColumn, value] of Object.entries(row)) {
        const fieldId = fieldIdMap.get(csvColumn);
        if (value === '') {
          continue;
        }
        if (fieldId) {
          fieldValues.set(fieldId, value);
        }
      }

      yield fieldValues;
    }
  }
}

const capImportRecordCount = (planned: number, maxRowCount: number | undefined): number => {
  if (maxRowCount === undefined) {
    return planned;
  }
  return Math.min(planned, Math.max(0, maxRowCount));
};
