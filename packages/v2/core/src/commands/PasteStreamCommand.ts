import { err } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { type DomainError, domainError } from '../domain/shared/DomainError';
import { TableId } from '../domain/table/TableId';
import { ViewId } from '../domain/table/views/ViewId';
import type { RecordFilter } from '../queries/RecordFilterDto';
import { RecordSearch } from '../queries/RecordSearch';
import {
  MAX_PASTE_CELLS,
  pasteCommandInputSchema,
  type PasteGroup,
  parseClipboardText,
  type PasteSort,
  type SourceFieldMeta,
  validatePasteInputSize,
} from './PasteCommand';
import {
  normalizeRanges,
  type NormalizedRanges,
  type RangeType,
  validateRangesFormat,
} from './RangeUtils';
import { MAX_SELECTION_STREAM_BATCH_SIZE } from './shared/streamBatchSize';

export const pasteStreamCommandInputSchema = pasteCommandInputSchema.extend({
  batchSize: z.number().int().min(1).max(MAX_SELECTION_STREAM_BATCH_SIZE).optional(),
  targetRecordIds: z.array(z.string()).optional(),
  excludedTargetRecordIds: z.array(z.string()).optional(),
  targetFieldIds: z.array(z.string()).optional(),
  newRecordFields: z.record(z.string(), z.unknown()).optional(),
});

export type IPasteStreamCommandInput = z.input<typeof pasteStreamCommandInputSchema>;

export class PasteStreamCommand {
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
    readonly maxPasteCells: number,
    readonly targetRecordIds?: ReadonlyArray<string>,
    readonly excludedTargetRecordIds?: ReadonlyArray<string>,
    readonly targetFieldIds?: ReadonlyArray<string>,
    readonly batchSize?: number,
    readonly newRecordFields?: Readonly<Record<string, unknown>>
  ) {}

  static create(
    raw: unknown,
    maxPasteCells = MAX_PASTE_CELLS
  ): Result<PasteStreamCommand, DomainError> {
    const parsed = pasteStreamCommandInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: 'Invalid PasteStreamCommand input',
          details: z.formatError(parsed.error),
        })
      );
    }

    const { ranges, type } = parsed.data;
    const validationResult = validateRangesFormat(ranges, type);
    if (validationResult.isErr()) {
      return err(validationResult.error);
    }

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
          new PasteStreamCommand(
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
            maxPasteCells,
            parsed.data.targetRecordIds,
            parsed.data.excludedTargetRecordIds,
            parsed.data.targetFieldIds,
            parsed.data.batchSize,
            parsed.data.newRecordFields
          )
      )
    );
  }

  normalizeRanges(totalRows: number, totalCols: number): NormalizedRanges {
    return normalizeRanges(this.rawRanges, this.rangeType, totalRows, totalCols);
  }
}
