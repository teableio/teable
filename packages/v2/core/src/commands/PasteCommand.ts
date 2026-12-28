import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { domainError, type DomainError } from '../domain/shared/DomainError';
import { TableId } from '../domain/table/TableId';
import { ViewId } from '../domain/table/views/ViewId';
import { sortCollationSchema } from '../domain/table/views/ViewSort';
import { recordFilterSchema, type RecordFilter } from '../queries/RecordFilterDto';
import { RecordSearch, recordSearchInputSchema } from '../queries/RecordSearch';
import {
  flexibleRangesSchema,
  getStartCell,
  normalizeRanges,
  rangeTypeSchema,
  validateRangesFormat,
  type NormalizedRanges,
  type RangeType,
} from './RangeUtils';

/**
 * Source field metadata for intelligent type conversion during paste.
 * When pasting from another table, this helps convert values appropriately.
 */
export const sourceFieldMetaSchema = z.object({
  name: z.string().optional(),
  type: z.string(),
  cellValueType: z.string().optional(),
  isComputed: z.boolean().optional(),
  isLookup: z.boolean().optional(),
  isMultipleCellValue: z.boolean().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

export type SourceFieldMeta = z.infer<typeof sourceFieldMetaSchema>;

/**
 * Sort configuration for paste operation.
 * Must match the view's sort to ensure correct row mapping.
 */
export const pasteSortSchema = z.object({
  fieldId: z.string(),
  order: z.enum(['asc', 'desc']),
  collation: sortCollationSchema.optional(),
});

export type PasteSort = z.infer<typeof pasteSortSchema>;

export const pasteGroupSchema = z.object({
  fieldId: z.string(),
  order: z.enum(['asc', 'desc']),
});

export type PasteGroup = z.infer<typeof pasteGroupSchema>;

/**
 * Parse clipboard text (tab-separated values) into a 2D array.
 * Handles both Unix and Windows line endings.
 */
export function parseClipboardText(content: string): string[][] {
  const windowsNewline = '\r\n';
  const newline = '\n';
  const delimiter = '\t';

  const _newline = content.includes(windowsNewline) ? windowsNewline : newline;

  // Remove trailing/leading newlines
  if (content.endsWith(_newline)) {
    content = content.slice(0, -_newline.length);
  }
  if (content.startsWith(_newline)) {
    content = content.slice(_newline.length);
  }

  // Simple case: no quotes
  if (!content.includes('"')) {
    return content.split(_newline).map((row) => row.split(delimiter));
  }

  // Complex case: handle quoted cells
  const len = content.length;
  let cursor = 0;
  const tableData: string[][] = [];
  let row: string[] = [];
  let endOfRow = false;

  while (cursor < len) {
    let cell = '';
    let quoted = false;
    let endOfCell = false;

    if (content[cursor] === '"') {
      quoted = true;
    } else if (content[cursor] === delimiter) {
      endOfCell = true;
    } else if (content[cursor] === _newline) {
      endOfCell = true;
      endOfRow = true;
    } else {
      cell += content[cursor];
    }

    while (!endOfCell) {
      cursor++;
      if (cursor >= len) {
        endOfCell = true;
        endOfRow = true;
        cell = quoted ? `"${cell}` : cell;
        break;
      }
      if (content[cursor] === '"' && quoted) {
        if (content[cursor + 1] === '"') {
          cell += '"';
          cursor++;
        } else if (cell.includes(delimiter) || cell.includes(_newline)) {
          quoted = false;
        } else {
          cell = `"${cell}"`;
          quoted = false;
        }
      } else if (content[cursor] === delimiter) {
        if (quoted) {
          cell += delimiter;
        } else {
          endOfCell = true;
          break;
        }
      } else if (
        content[cursor] === _newline ||
        `${content[cursor]}${content[cursor + 1]}` === _newline
      ) {
        if (quoted) {
          cell += _newline;
        } else {
          endOfCell = true;
          endOfRow = true;
        }
        if (`${content[cursor]}${content[cursor + 1]}` === _newline) {
          cursor++;
        }
      } else {
        cell += content[cursor];
      }
    }
    cursor++;
    row.push(cell);

    // Handle trailing empty column (e.g., "text1"\t"text2"\t)
    if (endOfCell && cursor >= len && content[cursor - 1] === '\t') {
      endOfRow = true;
      row.push('');
    }

    if (endOfRow) {
      tableData.push(row);
      row = [];
      endOfRow = false;
    }
  }
  return tableData;
}

export const MAX_PASTE_CELLS = 50_000;

const maxPasteCellsError = (maxPasteCells: number) =>
  domainError.validation({
    code: 'validation.paste.max_cells_exceeded',
    message: `Exceed max paste cells ${maxPasteCells}`,
    details: { max: maxPasteCells },
    localization: { i18nKey: 'httpErrors.selection.exceedMaxPasteCells' },
  });

/**
 * Validate both submitted and selected cell counts without multiplying untrusted dimensions.
 * Every caller must invoke this before allocating an expanded paste grid.
 * The optional budget is supplied by trusted callers, outside the paste payload.
 */
export const validatePasteExpansion = (
  content: ReadonlyArray<ReadonlyArray<unknown>>,
  targetRows: number,
  targetCols: number,
  maxPasteCells: number = MAX_PASTE_CELLS
): Result<void, DomainError> => {
  if (!Number.isSafeInteger(maxPasteCells) || maxPasteCells <= 0) {
    return err(
      domainError.validation({
        code: 'validation.paste.invalid_max_cells',
        message: 'Paste cell limit must be a positive safe integer',
      })
    );
  }

  if (!Number.isSafeInteger(targetRows) || !Number.isSafeInteger(targetCols)) {
    return err(
      domainError.validation({
        code: 'validation.paste.invalid_expansion_dimensions',
        message: 'Invalid paste expansion dimensions',
      })
    );
  }

  if (
    targetRows > 0 &&
    targetCols > 0 &&
    (targetRows > maxPasteCells || targetCols > Math.floor(maxPasteCells / targetRows))
  ) {
    return err(maxPasteCellsError(maxPasteCells));
  }

  let submittedCells = 0;
  for (const row of content) {
    if (row.length > maxPasteCells - submittedCells) {
      return err(maxPasteCellsError(maxPasteCells));
    }
    submittedCells += row.length;
  }
  return ok(undefined);
};

export const validatePasteInputSize = (
  content: ReadonlyArray<ReadonlyArray<unknown>>,
  ranges: ReadonlyArray<readonly [number, number]>,
  rangeType: RangeType,
  maxPasteCells?: number
): Result<void, DomainError> => {
  if (rangeType === 'columns') {
    const [startCol, endCol] = ranges[0]!;
    return validatePasteExpansion(content, 1, endCol - startCol + 1, maxPasteCells);
  }
  if (rangeType === 'rows') {
    const [startRow, endRow] = ranges[0]!;
    return validatePasteExpansion(content, endRow - startRow + 1, 1, maxPasteCells);
  }
  const [startCol, startRow] = ranges[0]!;
  const [endCol, endRow] = ranges[1]!;
  return validatePasteExpansion(
    content,
    endRow - startRow + 1,
    endCol - startCol + 1,
    maxPasteCells
  );
};

export const pasteCommandInputSchema = z.object({
  tableId: z.string(),
  viewId: z.string(),
  /**
   * Target range. Format depends on 'type':
   * - columns: [[startCol, endCol]] - single element array
   * - rows: [[startRow, endRow]] - single element array
   * - default: [[startCol, startRow], [endCol, endRow]] - two element array
   */
  ranges: flexibleRangesSchema,
  /**
   * Paste content: Either a tab-separated string (clipboard format) or
   * a 2D array where outer array is rows, inner array is columns.
   * Values can be any type and will be converted based on target field types.
   */
  content: z.string().or(z.array(z.array(z.unknown()))),
  /**
   * Selection type:
   * - 'columns': Entire columns selected. ranges = [[startCol, endCol]]
   * - 'rows': Entire rows selected. ranges = [[startRow, endRow]]
   * - undefined: Cell range selected. ranges = [[startCol, startRow], [endCol, endRow]]
   */
  type: rangeTypeSchema,
  /**
   * Filter to apply when querying existing records.
   * This should match the view's current filter to ensure correct row mapping.
   */
  filter: recordFilterSchema.optional(),
  /**
   * Filter to determine which records can be updated.
   * Records matching this filter will be updated; non-matching records will be skipped.
   * This is separate from `filter` to allow querying all records but only updating allowed ones.
   */
  updateFilter: recordFilterSchema.optional(),
  /**
   * V1-compatible search tuple.
   * Internally this is normalized into a RecordSearch object so row-mapping logic
   * can reason about "all fields vs specific fields" and "hide unmatched rows"
   * without relying on positional array indices.
   */
  search: recordSearchInputSchema,
  /**
   * Source field metadata (optional).
   * Used for intelligent type conversion when pasting from another table.
   */
  sourceFields: z.array(sourceFieldMetaSchema).optional(),
  /**
   * Enable type conversion (e.g., "123" → 123 for number fields).
   * Also enables link title resolution (converting display titles to record IDs).
   */
  typecast: z.boolean().default(true),
  /**
   * Custom field order for paste operation.
   * When provided, paste content columns map to these field IDs in order,
   * instead of using the view's column order.
   */
  projection: z.array(z.string()).optional(),
  /**
   * Sort configuration for the view.
   * This is critical for ensuring paste targets the correct rows.
   * If not provided, records are sorted by auto_number (creation order).
   */
  sort: z.array(pasteSortSchema).optional(),
  /**
   * Group configuration for row ordering.
   * When provided, this overrides the view default group configuration.
   */
  groupBy: z.array(pasteGroupSchema).optional(),
  /**
   * Ignore view-level query defaults (filter/sort/group) and use only request parameters.
   */
  ignoreViewQuery: z.boolean().optional().default(false),
});

export type IPasteCommandInput = z.input<typeof pasteCommandInputSchema>;

export class PasteCommand {
  private constructor(
    readonly tableId: TableId,
    readonly viewId: ViewId,
    readonly rawRanges: ReadonlyArray<readonly [number, number]>,
    readonly rangeType: RangeType,
    readonly content: ReadonlyArray<ReadonlyArray<unknown>>,
    readonly filter: RecordFilter | undefined,
    readonly updateFilter: RecordFilter | undefined,
    readonly search: RecordSearch | undefined,
    readonly sourceFields: ReadonlyArray<SourceFieldMeta> | undefined,
    readonly typecast: boolean,
    readonly projection: ReadonlyArray<string> | undefined,
    readonly sort: ReadonlyArray<PasteSort> | undefined,
    readonly groupBy: ReadonlyArray<PasteGroup> | undefined,
    readonly ignoreViewQuery: boolean,
    readonly maxPasteCells: number
  ) {}

  static create(raw: unknown, maxPasteCells = MAX_PASTE_CELLS): Result<PasteCommand, DomainError> {
    const parsed = pasteCommandInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: 'Invalid PasteCommand input',
          details: z.formatError(parsed.error),
        })
      );
    }

    const { ranges, type } = parsed.data;
    const validationResult = validateRangesFormat(ranges, type);
    if (validationResult.isErr()) {
      return err(validationResult.error);
    }
    // Paste currently supports a single contiguous range for rows/columns.
    if ((type === 'columns' || type === 'rows') && ranges.length !== 1) {
      return err(
        domainError.validation({
          message: `For type '${type}', ranges must have exactly 1 element [[start, end]], got ${ranges.length}`,
        })
      );
    }

    const content =
      typeof parsed.data.content === 'string'
        ? parseClipboardText(parsed.data.content)
        : parsed.data.content;
    const sizeResult = validatePasteInputSize(content, ranges, type, maxPasteCells);
    if (sizeResult.isErr()) return err(sizeResult.error);

    return TableId.create(parsed.data.tableId).andThen((tableId) =>
      ViewId.create(parsed.data.viewId).map(
        (viewId) =>
          new PasteCommand(
            tableId,
            viewId,
            parsed.data.ranges,
            parsed.data.type,
            content,
            parsed.data.filter ?? undefined,
            parsed.data.updateFilter ?? undefined,
            RecordSearch.fromOptionalTuple(parsed.data.search),
            parsed.data.sourceFields,
            parsed.data.typecast,
            parsed.data.projection,
            parsed.data.sort,
            parsed.data.groupBy,
            parsed.data.ignoreViewQuery ?? false,
            maxPasteCells
          )
      )
    );
  }

  /**
   * Normalize ranges to standard format [[startCol, startRow], [endCol, endRow]].
   * This requires table dimensions for columns/rows type.
   *
   * @param totalRows Total number of rows in the table (needed for 'columns' type)
   * @param totalCols Total number of columns in the table (needed for 'rows' type)
   */
  normalizeRanges(totalRows: number, totalCols: number): NormalizedRanges {
    return normalizeRanges(this.rawRanges, this.rangeType, totalRows, totalCols);
  }

  /** The top-left cell of the target selection. */
  get startCell(): [number, number] {
    return getStartCell(this.rawRanges, this.rangeType);
  }

  /** The start column of the target selection. */
  get startCol(): number {
    return this.startCell[0];
  }

  /** The start row of the target selection. */
  get startRow(): number {
    return this.startCell[1];
  }

  /** Get the number of rows in the paste content */
  get rowCount(): number {
    return this.content.length;
  }

  /** Get the number of columns in the paste content */
  get colCount(): number {
    return this.content[0]?.length ?? 0;
  }

  /**
   * Generate an iterable of row data with their target row indices.
   * Useful for streaming processing.
   * Note: startRow is calculated from normalized ranges.
   */
  *rows(
    startRow: number = this.startRow
  ): Generator<{ rowIndex: number; data: ReadonlyArray<unknown> }> {
    for (let i = 0; i < this.content.length; i++) {
      yield {
        rowIndex: startRow + i,
        data: this.content[i]!,
      };
    }
  }
}
