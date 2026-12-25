import { setImmediate } from 'node:timers/promises';

import {
  domainError,
  type DomainError,
  type IImportSourceAdapter,
  type IImportOptions,
  type IImportParseResult,
  type IImportSource,
  type ImportRowShape,
} from '@teable/v2-core';
import { err, ok, type Result } from 'neverthrow';
import type { ISsrfSafeFetchFn } from '@teable/v2-utils';

import { BiffWorkbook } from './excel/BiffWorkbook';
import { DiskFile } from './excel/DiskStringTable';
import { HtmlWorkbook } from './excel/HtmlWorkbook';
import {
  excelError,
  TemporaryWorkbook,
  type PhysicalExcelRow,
  type StreamingWorkbook,
} from './excel/TemporaryWorkbook';
import { XmlWorkbook } from './excel/XmlWorkbook';
import { ZipWorkbook } from './excel/ZipWorkbook';

const excelHeaderScanRows = 30;
/** Rows are produced without I/O in between, so other work gets a turn this often. */
const eventLoopSliceMs = 10;

async function openWorkbook(owner: TemporaryWorkbook): Promise<StreamingWorkbook> {
  const file = new DiskFile(owner.path, owner);
  const signature = file.read(0, Math.min(file.size, 512));
  file.close();
  if (signature[0] === 0x50 && signature[1] === 0x4b) return ZipWorkbook.open(owner);
  const encoding =
    signature[0] === 0xff && signature[1] === 0xfe
      ? 'utf-16le'
      : signature[0] === 0xfe && signature[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';
  const text = new TextDecoder(encoding).decode(signature).trimStart();
  if (/<(?:\w+:)?Workbook\b/i.test(text)) return XmlWorkbook.open(owner);
  if (/<(?:!doctype\s+html|html|table)\b/i.test(text)) return HtmlWorkbook.open(owner);
  if (text.startsWith('<')) return XmlWorkbook.open(owner);
  return BiffWorkbook.open(owner);
}

async function scanHeader(physical: AsyncIterator<PhysicalExcelRow>) {
  const prefix: PhysicalExcelRow[] = [];
  let header: PhysicalExcelRow | undefined;
  let filled = 0;
  let lastNonEmptyIndex = -1;
  let next = await physical.next();
  while (!next.done) {
    prefix.push(next.value);
    if (next.value.index >= excelHeaderScanRows) break;
    const count = next.value.values.reduce((sum, value) => sum + (value?.trim() ? 1 : 0), 0);
    // Only a gap immediately after the candidate signals a separate title block.
    // A later gap inside the data must not discard rows already seen.
    const separated =
      header?.index === lastNonEmptyIndex && next.value.index > lastNonEmptyIndex + 1;
    if (
      count > filled &&
      (!header || filled === 1 || separated || next.value.values.length > header.values.length)
    ) {
      filled = count;
      header = next.value;
    }
    if (count > 0) lastNonEmptyIndex = next.value.index;
    next = await physical.next();
  }
  return { prefix, header, exhausted: next.done === true };
}

async function* remainingRows(
  physical: AsyncIterator<PhysicalExcelRow>,
  prefix: PhysicalExcelRow[],
  start: number,
  exhausted: boolean
): AsyncGenerator<PhysicalExcelRow> {
  while (prefix.length) {
    // The fixed header window releases each consumed row immediately.
    const row = prefix.shift()!;
    if (row.index >= start) yield row;
  }
  while (!exhausted) {
    const next = await physical.next();
    if (next.done) break;
    yield next.value;
  }
}

/** Lets other work run once the rows, and whoever reads them, have kept the event loop busy. */
function eventLoopTurns(): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < eventLoopSliceMs) return;
    return setImmediate().then(() => {
      since = performance.now();
    });
  };
}

async function* shapedRows(
  owner: TemporaryWorkbook,
  physical: AsyncIterator<PhysicalExcelRow>,
  prefix: PhysicalExcelRow[],
  start: number,
  width: number,
  exhausted: boolean,
  sourceRows: WeakMap<ReadonlyArray<unknown>, number>,
  shape: ImportRowShape
): AsyncGenerator<ReadonlyArray<unknown>> {
  const takeTurns = eventLoopTurns();
  const at = (index: number, values: ReadonlyArray<unknown>) => {
    sourceRows.set(values, index + 1);
    return values;
  };
  let index = start;
  try {
    for await (const { index: rowIndex, values } of remainingRows(
      physical,
      prefix,
      start,
      exhausted
    )) {
      while (shape !== 'stored' && index < rowIndex) {
        await takeTurns();
        yield at(index, shape === 'padded' ? Array<string>(width).fill('') : []);
        index++;
      }
      await takeTurns();
      if (shape === 'padded') {
        yield at(
          rowIndex,
          Array.from({ length: width }, (_, column) => values[column] ?? '')
        );
      } else {
        yield at(rowIndex, values.length > width ? values.slice(0, width) : values);
      }
      index = rowIndex + 1;
    }
  } finally {
    await owner.close();
  }
}

function ownedRows(
  owner: TemporaryWorkbook,
  rows: AsyncGenerator<ReadonlyArray<unknown>>
): AsyncIterableIterator<ReadonlyArray<unknown>> {
  // Generator finally does not run when return() precedes the first next().
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => rows.next(),
    async return() {
      try {
        return await rows.return(undefined);
      } finally {
        await owner.close();
      }
    },
    async throw(cause) {
      try {
        return await rows.throw(cause);
      } finally {
        await owner.close();
      }
    },
  };
}

async function sheetRows(
  owner: TemporaryWorkbook,
  workbook: StreamingWorkbook,
  target: string,
  shape: ImportRowShape = 'padded'
): Promise<Pick<IImportParseResult, 'headers' | 'rowsAsync' | 'rowCount' | 'getSourceRowNumber'>> {
  const physical = workbook.rows(target)[Symbol.asyncIterator]();
  owner.own(async () => {
    await physical.return?.();
  });
  const { prefix, header, exhausted } = await scanHeader(physical);
  if (!header) {
    await owner.close();
    return {
      headers: [],
      rowsAsync: {
        async *[Symbol.asyncIterator]() {
          yield* [];
        },
      },
      rowCount: 0,
    };
  }
  const headers = Array.from(
    { length: header.values.length },
    (_, index) => header.values[index] || `Column_${index + 1}`
  );
  const sourceRows = new WeakMap<ReadonlyArray<unknown>, number>();
  const rowCount =
    exhausted && shape !== 'stored'
      ? prefix[prefix.length - 1].index - header.index + 1
      : undefined;
  return {
    headers,
    rowCount,
    getSourceRowNumber: (row) => sourceRows.get(row),
    rowsAsync: ownedRows(
      owner,
      shapedRows(
        owner,
        physical,
        prefix,
        header.index,
        headers.length,
        exhausted,
        sourceRows,
        shape
      )
    ),
  };
}

/** Rows, shared strings and source bytes are never retained as a workbook in memory. */
export class ExcelImportAdapter implements IImportSourceAdapter {
  constructor(private readonly fetchFn?: ISsrfSafeFetchFn) {}

  readonly supportedTypes = ['xlsx', 'xls', 'excel'] as const;

  supports(type: string): boolean {
    return (this.supportedTypes as readonly string[]).includes(type);
  }

  async parse(
    source: IImportSource,
    options?: IImportOptions
  ): Promise<Result<IImportParseResult, DomainError>> {
    let owner: TemporaryWorkbook | undefined;
    try {
      owner = await TemporaryWorkbook.open(source, this.fetchFn);
      const workbook = await openWorkbook(owner);
      const sheets = workbook.sheets.map(({ name, index }) => ({ name, index }));
      if (!sheets.length) {
        await owner.close();
        return err(
          domainError.validation({
            message: 'Excel file has no sheets',
            code: 'import.excel.no_sheets',
          })
        );
      }
      const currentSheet = options?.sheetName ?? sheets[0].name;
      if (!sheets.some((sheet) => sheet.name === currentSheet)) {
        await owner.close();
        return err(
          domainError.validation({
            message: `Sheet "${currentSheet}" not found`,
            code: 'import.excel.sheet_not_found',
          })
        );
      }
      const rows = await sheetRows(owner, workbook, currentSheet, options?.rowShape);
      return ok({ ...rows, sheets, currentSheet });
    } catch (cause) {
      await owner?.close();
      return err(excelError(cause));
    }
  }

  async analyze(
    source: IImportSource,
    options?: IImportOptions,
    previewRows = 500
  ): Promise<
    Result<
      {
        headers: ReadonlyArray<string>;
        sampleRows: ReadonlyArray<ReadonlyArray<unknown>>;
        sheets: ReadonlyArray<{ name: string; index: number }>;
      },
      DomainError
    >
  > {
    const parsed = await this.parse(source, options);
    if (parsed.isErr()) return err(parsed.error);
    const { headers, rowsAsync, sheets } = parsed.value;
    const sampleRows: unknown[][] = [];
    const skip = options?.skipFirstNLines ?? 1;
    let index = 0;
    try {
      if (rowsAsync && previewRows > 0) {
        for await (const row of rowsAsync) {
          if (index++ < skip) continue;
          sampleRows.push([...row]);
          if (sampleRows.length >= previewRows) break;
        }
      } else await rowsAsync?.[Symbol.asyncIterator]().return?.();
      return ok({ headers, sampleRows, sheets: sheets ?? [] });
    } catch (cause) {
      return err(excelError(cause));
    }
  }
}
