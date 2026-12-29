import type { IAttachmentCellValue } from '@teable/core';
import type { ICopyVo, IPasteRo } from '@teable/openapi';
import { RangeType, UploadType } from '@teable/openapi';
import type { CombinedSelection, IRecordIndexMap } from '@teable/sdk/components';
import { SelectionRegionType } from '@teable/sdk/components';
import type { Field } from '@teable/sdk/model';
import {
  extractTableContent,
  extractHtmlHeader,
  serializerCellValueHtml,
  serializerHtml,
  isTeableHTML,
  parseNormalHtml,
} from '@/features/app/utils/clipboard';
import { uploadFiles } from '@/features/app/utils/uploadFile';
import { getSelectionCell } from './selection';

export enum ClipboardTypes {
  text = 'text/plain',
  html = 'text/html',
  Files = 'Files',
}

export const rangeTypes = {
  [SelectionRegionType.Columns]: RangeType.Columns,
  [SelectionRegionType.Rows]: RangeType.Rows,
  [SelectionRegionType.Cells]: undefined,
  [SelectionRegionType.None]: undefined,
};

export const isSafari = () => /^(?:(?!chrome|android).)*safari/i.test(navigator.userAgent);

export const copyHandler = async (getCopyData: () => Promise<ICopyVo>) => {
  // Safari requires clipboard.write to happen in the original user gesture. Start the request
  // synchronously and share it between MIME producers so large selections are fetched only once.
  const copyDataPromise = getCopyData();
  const getText = async () => {
    const { content } = await copyDataPromise;
    return new Blob([content], { type: ClipboardTypes.text });
  };
  const getHtml = async () => {
    const { header, content, rawContent } = await copyDataPromise;
    const html = rawContent
      ? serializerCellValueHtml(rawContent, header, content)
      : serializerHtml(content, header);
    return new Blob([html], { type: ClipboardTypes.html });
  };

  if (isSafari()) {
    await navigator.clipboard.write([
      new ClipboardItem({
        [ClipboardTypes.text]: getText(),
        [ClipboardTypes.html]: getHtml(),
      }),
    ]);
    return;
  }

  await navigator.clipboard.write([
    new ClipboardItem({
      [ClipboardTypes.text]: await getText(),
      [ClipboardTypes.html]: await getHtml(),
    }),
  ]);
};

export const filePasteHandler = async ({
  files,
  fields,
  recordMap,
  selection,
  baseId,
  requestPaste,
}: {
  selection: CombinedSelection;
  recordMap: IRecordIndexMap;
  fields: Field[];
  files: FileList;
  baseId?: string;
  requestPaste: (
    content: unknown[][],
    type: RangeType | undefined,
    ranges: IPasteRo['ranges']
  ) => Promise<unknown>;
}) => {
  const selectionCell = getSelectionCell(selection);
  const attachments = await uploadFiles(files, UploadType.Table, baseId);

  if (selectionCell) {
    const [fieldIndex, recordIndex] = selectionCell;
    const record = recordMap[recordIndex];
    const field = fields[fieldIndex];
    const oldCellValue = (record.getCellValue(field.id) as IAttachmentCellValue) || [];
    await record.updateCell(field.id, [...oldCellValue, ...attachments]);
  } else {
    await requestPaste([[attachments]], rangeTypes[selection.type], selection.serialize());
  }
};

export const textPasteHandler = async (
  e: React.ClipboardEvent,
  selection: CombinedSelection,
  requestPaste: (
    content: string | unknown[][] | undefined,
    type: RangeType | undefined,
    ranges: IPasteRo['ranges'],
    header: IPasteRo['header']
  ) => Promise<void>
) => {
  const hasHtml = e.clipboardData.types.includes(ClipboardTypes.html);
  const html = hasHtml ? e.clipboardData.getData(ClipboardTypes.html) : '';
  const header = extractHtmlHeader(html);
  const text = e.clipboardData.types.includes(ClipboardTypes.text)
    ? e.clipboardData.getData(ClipboardTypes.text)
    : '';

  const cellValues = hasHtml
    ? isTeableHTML(html)
      ? extractTableContent(html)
      : parseNormalHtml(html)
    : [];

  if (header.error) {
    throw new Error(header.error);
  }

  await requestPaste(
    hasHtml ? cellValues : text,
    rangeTypes[selection.type],
    selection.serialize(),
    header.result
  );
};

export const textPasteHandlerWithData = async <T>(
  clipboardData: {
    html: string;
    text: string;
    hasHtml: boolean;
  },
  selection: CombinedSelection,
  requestPaste: (
    content: string | unknown[][] | undefined,
    type: RangeType | undefined,
    ranges: IPasteRo['ranges'],
    header: IPasteRo['header']
  ) => Promise<T>
) => {
  const { html, text, hasHtml } = clipboardData;
  const header = extractHtmlHeader(html);

  const cellValues = hasHtml
    ? isTeableHTML(html)
      ? extractTableContent(html)
      : parseNormalHtml(html)
    : [];

  if (header.error) {
    throw new Error(header.error);
  }

  return requestPaste(
    hasHtml ? cellValues : text,
    rangeTypes[selection.type],
    selection.serialize(),
    header.result
  );
};

export const getCellPasteInfo = (e: React.ClipboardEvent) => {
  const hasHtml = e.clipboardData.types.includes(ClipboardTypes.html);
  const html = hasHtml ? e.clipboardData.getData(ClipboardTypes.html) : '';
  const header = extractHtmlHeader(html);

  return {
    cellValues: hasHtml
      ? isTeableHTML(html)
        ? extractTableContent(html)
        : parseNormalHtml(html)
      : [],
    header,
  };
};

export const getExpandInfo = (
  selection: CombinedSelection,
  rowCount: number | null,
  fields: Field[],
  cellValues?: unknown[][]
) => {
  if (!rowCount || !cellValues) {
    return {
      isExpand: false,
      expandRowCount: 0,
      expandColCount: 0,
    };
  }

  const computedFieldIndexes = fields.filter((field) => field.isComputed).map((field) => field.id);

  if (selection.type === SelectionRegionType.Cells) {
    const [startRange, endRange] = selection.ranges;
    const [startCol, startRow] = startRange;
    const [endCol, endRow] = endRange;
    const selectionRows = endRow - startRow + 1;
    const selectionCols = endCol - startCol + 1;
    const pasteRecordLength = cellValues?.length ?? 0;
    const pasteFieldsLength = cellValues?.[0]?.length ?? 0;
    const additionRecordsLength = rowCount ? pasteRecordLength - (rowCount - startRow) : 0;
    const additionFieldsLength =
      pasteFieldsLength - (fields.length - startCol - computedFieldIndexes.length);

    const isExpand = additionRecordsLength > 0 || additionFieldsLength > 0;

    return {
      isExpand,
      expandRowCount: selectionRows,
      expandColCount: selectionCols,
    };
  }

  return {
    isExpand: false,
    expandRowCount: 0,
    expandColCount: 0,
  };
};
