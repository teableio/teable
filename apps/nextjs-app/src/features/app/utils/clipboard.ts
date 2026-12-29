import { FieldType, parseClipboardText, type IFieldVo } from '@teable/core';
import { clipboardFieldSchema, type IClipboardFieldVo } from '@teable/openapi';
import { createFieldInstance } from '@teable/sdk/model';
import { z } from 'zod';
import { fromZodError } from 'zod-validation-error';

const teableHtmlMarker = 'data-teable-html-marker';
const teableHeader = 'data-teable-html-header';

const lineTag = '<br data-teable-line-tag="1" style="mso-data-placement:same-cell;">';

export const escapeHTML = (str: string) => {
  const p = document.createElement('p');
  p.appendChild(document.createTextNode(str));
  return p.innerHTML;
};

export const serializerHtml = (data: string, headers: IClipboardFieldVo[]) => {
  const tableData = parseClipboardText(data);
  const bodyContent = tableData
    .map((row) => {
      return `<tr>${row
        .map((cell, index) => {
          const header = headers[index];
          if (header.type === FieldType.LongText) {
            return `<td>${cell.replaceAll('\n', lineTag)}</td>`;
          }
          return `<td>${cell}</td>`;
        })
        .join('')}</tr>`;
    })
    .join('');

  return `<meta charset="utf-8"><table ${teableHtmlMarker}="1" ${teableHeader}="${encodeURIComponent(JSON.stringify(headers))}"><tbody>${bodyContent}</tbody></table>`;
};

export function serializerCellValueHtml(
  data: unknown[][],
  headers: IFieldVo[],
  displayContent?: undefined
): string;
export function serializerCellValueHtml(
  data: unknown[][],
  headers: IClipboardFieldVo[],
  displayContent?: string
): string;
export function serializerCellValueHtml(
  data: unknown[][],
  headers: IClipboardFieldVo[],
  displayContent?: string
) {
  // Async copy may intentionally carry formatted strings instead of raw link/attachment values.
  // Its existing plain-text payload is the display source, never a value to re-format as an object.
  // Persisted lookup headers lack link metadata and only appear on the displayContent path.
  const displayRows = displayContent == null ? undefined : parseClipboardText(displayContent);
  const fields = displayRows
    ? undefined
    : headers.map((header) => createFieldInstance(header as IFieldVo));
  const bodyContent = data
    .map((row, rowIndex) => {
      return `<tr>${row
        .map((cell, index) => {
          const displayValue = displayRows
            ? (displayRows[rowIndex]?.[index] ?? '')
            : fields![index].cellValue2String(cell);
          const safeHtml = escapeHTML(displayValue);
          if (headers[index].type === FieldType.LongText) {
            return `<td data-teable-cell-value="${encodeURIComponent(JSON.stringify(cell == null ? null : cell))}">${safeHtml.replaceAll('\n', lineTag)}</td>`;
          }
          return `<td data-teable-cell-value="${encodeURIComponent(JSON.stringify(cell == null ? null : cell))}">${safeHtml}</td>`;
        })
        .join('')}</tr>`;
    })
    .join('');

  return `<meta charset="utf-8"><table ${teableHtmlMarker}="1" ${teableHeader}="${encodeURIComponent(JSON.stringify(headers))}"><tbody>${bodyContent}</tbody></table>`;
}

export const extractHtmlHeader = (html?: string) => {
  if (!html || !isTeableHTML(html)) {
    return { result: undefined };
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const table = doc.querySelector('table');
  const headerStr = table?.getAttribute(teableHeader);
  const headers = headerStr ? JSON.parse(decodeURIComponent(headerStr)) : undefined;
  if (!headers) {
    return { result: undefined };
  }
  const validate = z.array(clipboardFieldSchema).safeParse(headers);
  if (!validate.success) {
    return { result: undefined, error: fromZodError(validate.error).message };
  }
  return { result: validate.data };
};

export const isTeableHTML = (html: string) => {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const table = doc.querySelector('table');
  return Boolean(table?.getAttribute(teableHtmlMarker));
};

export const extractTableContent = (html: string) => {
  if (!html || !isTeableHTML(html)) {
    return undefined;
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const table = doc.querySelector('table');

  if (!table) {
    return undefined;
  }

  const rows = table.querySelectorAll('tr');
  const content: unknown[][] = [];

  rows.forEach((row) => {
    const rowData: unknown[] = [];
    const cells = row.querySelectorAll('td');
    cells.forEach((cell) => {
      const cellText = cell.textContent || '';
      const cellValue = cell.dataset.teableCellValue;
      if (!cellValue) {
        rowData.push(cellText);
        return;
      }

      const cellValueObj = JSON.parse(decodeURIComponent(cellValue));
      rowData.push(cellValueObj);
    });

    if (rowData.length > 0) {
      content.push(rowData);
    }
  });
  return content;
};

export const parseNormalHtml = (html: string) => {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const table = doc.querySelector('table');
  if (!table) {
    return [[doc.body.textContent || '']];
  }
  const rows = Array.from(table.rows);
  return rows.map((row) => {
    const cells = Array.from(row.cells);
    return cells.map((cell) => cell.textContent || '');
  });
};
