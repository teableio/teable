import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  createImportNamer,
  ImportTabularTableService,
} from '../application/services/ImportTabularTableService';
import type { ImportTabularTableResult } from '../application/services/ImportTabularTableService';
import { RecordWritePluginRunner } from '../application/services/RecordWritePluginRunner';
import { TableOperationPluginRunner } from '../application/services/TableOperationPluginRunner';
import type { DomainError } from '../domain/shared/DomainError';
import { domainError } from '../domain/shared/DomainError';
import type { CsvParseResult } from '../ports/CsvParser';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import type { IImportParseResult } from '../ports/import/IImportSource';
import * as IImportSourceRegistryPort from '../ports/import/IImportSourceRegistry';
import type { IDomainWriteTransaction } from '../ports/DomainWriteTransaction';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import * as TableRecordRepositoryPort from '../ports/TableRecordRepository';
import * as TableRepositoryPort from '../ports/TableRepository';
import * as TableSchemaRepositoryPort from '../ports/TableSchemaRepository';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import * as UnitOfWorkPort from '../ports/UnitOfWork';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import type { ImportExcelColumn } from './ImportExcelCommand';
import { ImportExcelCommand } from './ImportExcelCommand';

export { ImportTabularTableResult as ImportExcelResult } from '../application/services/ImportTabularTableService';

const excelCellToString = (value: unknown): string => {
  if (value == null) {
    return '';
  }
  return String(value);
};

/** The widest a sheet can be; its last column is XFD. */
const maxExcelColumns = 16_384;

export const uniquifyExcelHeaders = (headers: ReadonlyArray<string>): string[] => {
  const toUniqueName = createImportNamer();
  return headers.map((header, index) => toUniqueName(header || `Column_${index + 1}`));
};

export const excelParseResultToCsvParseResult = (
  parseResult: IImportParseResult,
  useFirstRowAsHeader: boolean,
  columns?: ReadonlyArray<ImportExcelColumn>
): Result<CsvParseResult, DomainError> => {
  const skipFirstNLines = useFirstRowAsHeader ? 1 : 0;
  let headers: string[];
  if (useFirstRowAsHeader) {
    headers = uniquifyExcelHeaders(
      parseResult.headers.map((header, index) => header || `Column_${index + 1}`)
    );
  } else {
    const givenNames = new Map<number, string | undefined>();
    let columnCount = parseResult.headers.length;
    for (const { sourceColumnIndex, name } of columns ?? []) {
      if (!givenNames.has(sourceColumnIndex)) givenNames.set(sourceColumnIndex, name);
      // The index comes from the request. One past the last column of a sheet is reported as out
      // of range later on, and must not decide how long this list gets.
      if (sourceColumnIndex < maxExcelColumns) {
        columnCount = Math.max(columnCount, sourceColumnIndex + 1);
      }
    }
    const toUniqueName = createImportNamer();
    headers = Array.from({ length: columnCount }, (_, index) =>
      toUniqueName(givenNames.get(index) || `Field ${index + 1}`)
    );
  }

  if (headers.length === 0) {
    return err(
      domainError.validation({
        message: 'Excel sheet has no columns',
        code: 'import.excel.no_columns',
        localization: { i18nKey: 'httpErrors.import.excelSheetNoColumns' },
      })
    );
  }

  const sourceRowNumbers = new WeakMap<Record<string, string>, number>();
  // Only the cells the import reads and the row stores: a sheet can be 16,384 columns wide
  // and leave out a million rows.
  const importedIndexes = columns?.length
    ? [...new Set(columns.map((column) => column.sourceColumnIndex))]
    : undefined;
  const mapRow = (row: ReadonlyArray<unknown>, rowNumber: number): Record<string, string> => {
    const record: Record<string, string> = {};
    for (const index of importedIndexes ?? Object.keys(row).map(Number)) {
      const cell = excelCellToString(row[index]);
      if (cell && index < headers.length) record[headers[index]] = cell;
    }
    sourceRowNumbers.set(record, parseResult.getSourceRowNumber?.(row) ?? rowNumber);
    return record;
  };

  function* namedRows(rows: Iterable<ReadonlyArray<unknown>>): Iterable<Record<string, string>> {
    let rowIndex = 0;
    for (const row of rows) {
      if (rowIndex++ < skipFirstNLines) {
        continue;
      }
      yield mapRow(row, rowIndex);
    }
  }

  async function* namedRowsAsync(
    rows: AsyncIterable<ReadonlyArray<unknown>>
  ): AsyncIterable<Record<string, string>> {
    let rowIndex = 0;
    for await (const row of rows) {
      if (rowIndex++ < skipFirstNLines) {
        continue;
      }
      yield mapRow(row, rowIndex);
    }
  }

  const dataRowCount =
    parseResult.rowCount != null ? Math.max(parseResult.rowCount - skipFirstNLines, 0) : undefined;

  if (parseResult.rowsAsync) {
    return ok({
      headers,
      rows: [],
      rowsAsync: namedRowsAsync(parseResult.rowsAsync),
      rowCount: dataRowCount,
      firstDataRowNumber: skipFirstNLines + 1,
      getSourceRowNumber: (row) => sourceRowNumbers.get(row),
    });
  }

  return ok({
    headers,
    rows: namedRows(parseResult.rows ?? []),
    rowCount: dataRowCount,
    firstDataRowNumber: skipFirstNLines + 1,
    getSourceRowNumber: (row) => sourceRowNumbers.get(row),
  });
};

/**
 * Excel 新建表导入 Handler。
 *
 * 1. 通过 import source registry 解析指定 worksheet
 * 2. 将 array rows 转成 CSV 风格 named rows（重复表头 uniquify）
 * 3. 复用 ImportTabularTableService 建表并同步写入数据
 */
@CommandHandler(ImportExcelCommand)
@injectable()
export class ImportExcelHandler implements ICommandHandler<
  ImportExcelCommand,
  ImportTabularTableResult
> {
  private readonly tabularImporter: ImportTabularTableService;

  constructor(
    @inject(v2CoreTokens.importSourceRegistry)
    private readonly registry: IImportSourceRegistryPort.IImportSourceRegistry,
    @inject(v2CoreTokens.tableRepository)
    tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableSchemaRepository)
    tableSchemaRepository: TableSchemaRepositoryPort.ITableSchemaRepository,
    @inject(v2CoreTokens.tableRecordRepository)
    tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    @inject(v2CoreTokens.domainWriteTransaction)
    domainWriteTransaction: IDomainWriteTransaction,
    @inject(v2CoreTokens.unitOfWork)
    unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.recordWritePluginRunner)
    recordWritePluginRunner: RecordWritePluginRunner = new RecordWritePluginRunner(
      [],
      new NoopLogger(),
      new DefaultTableMapper()
    ),
    @inject(v2CoreTokens.tableOperationPluginRunner)
    tableOperationPluginRunner: TableOperationPluginRunner = new TableOperationPluginRunner(
      [],
      new NoopLogger()
    )
  ) {
    this.tabularImporter = new ImportTabularTableService(
      tableRepository,
      tableSchemaRepository,
      tableRecordRepository,
      domainWriteTransaction,
      unitOfWork,
      recordWritePluginRunner,
      tableOperationPluginRunner
    );
  }

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: ImportExcelCommand
  ): Promise<Result<ImportTabularTableResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ImportTabularTableResult, DomainError>(async function* () {
      const adapter = yield* handler.registry.getAdapter(command.source.type);
      const parseResult = yield* await adapter.parse(command.source, {
        sheetName: command.sheetName,
        rowShape: 'short',
      });
      const csvParseResult = yield* excelParseResultToCsvParseResult(
        parseResult,
        command.useFirstRowAsHeader,
        command.columns
      );
      const totalRows =
        parseResult.rowCount != null
          ? Math.max(parseResult.rowCount - (command.useFirstRowAsHeader ? 1 : 0), 0)
          : undefined;
      command.onProgress?.({
        phase: 'parsing',
        processedRows: 0,
        currentBatch: 0,
        totalRows,
      });
      return handler.tabularImporter.import(context, {
        baseId: command.baseId,
        tableName: command.tableName,
        importData: command.importData,
        batchSize: command.batchSize,
        maxRowCount: command.maxRowCount,
        columns: command.columns,
        parseResult: csvParseResult,
        source: 'excel',
        onProgress: command.onProgress,
        truncateOnRowLimit: command.truncateOnRowLimit,
      });
    });
  }
}
